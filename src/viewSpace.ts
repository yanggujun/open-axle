/**
 * viewSpace.ts - the tabbed view space between the model chat and the right dock.
 *
 * The area (#view-space in src/index.html) stays hidden until a file is asked
 * for; from then on every VIEW/EDIT request lands here instead of in a modal
 * dialog. It hosts ONE TAB PER OPEN FILE and only ever renders the two kinds of
 * file it can draw:
 *
 *   - text/code  -> fileEditor.ts (Monaco) in its embedded mode;
 *   - image      -> imageViewer.ts in its embedded mode.
 *
 * Both modules are the same ones the modal dialogs use; embedded merely drops
 * the backdrop, the Escape/backdrop dismissal and the resize grip/maximize
 * controls, which belong to a floating window. Anything that is neither text nor
 * an image is refused here so the caller can fall back to its old path.
 *
 * The header carries the tab strip and, immediately LEFT of the close button, a
 * ONE-SHOT action that re-opens the ACTIVE file in a floating modal dialog. It
 * holds no state: every View/Edit request opens here regardless of how often
 * that button has been clicked, and the button is never pressed or highlighted.
 *
 * That action hands the dialog the tab's LIVE buffer, not the text the tab was
 * opened with: the file may have been edited in place since, and a toggle that
 * showed the open-time snapshot would silently drop those edits (see openModal).
 *
 * The left-edge grip resizes the area horizontally, mirroring #right-workspace.
 *
 * NOTE: this is RENDERER code, so it must not import src/common/common.ts: that
 * module imports fs and ssh2. The extension tables below therefore mirror the
 * classifier in common.ts (isTextFile / isImageFile / fileViewKind) by hand -
 * keep the two in step when a new extension becomes viewable.
 */

import { openFileEditor } from './fileEditor';
import {
  enterSearchInVisiblePathBox,
  setPathBoxModelNameProvider,
  setPathBoxOpenHandler
} from './pathBox';
import type { PathBoxHandle } from './pathBox';
// ONE markdown-it configuration, shared with the chat log (src/renderer.ts), so
// a .md file previewed here renders exactly as the same text does in the chat.
import { renderMarkdownHtml } from './markdown';
import type { FileEditorSaveResult } from './fileEditor';
import { openImageViewer } from './imageViewer';
// VIM VIEW: the modal-editor surface mounted for text tabs while the model's
// vim toggle is on. It mirrors the openFileEditor contract (same options, same
// handle), so this module can pick either surface without knowing which one it
// mounted.
import { openVimTextPane, buildVimLogoSvg } from './vimTextPane';
// The per-file-type SVG artwork the right-dock Files tab already paints on its
// rows (src/filesTab.ts). Reused here so a tab in this area is identifiable at a
// glance by the SAME mark the file carries in the tree it was opened from,
// instead of only by its name. getFileIcon() returns a plain SVG document
// string resolved per file name and then per extension, with its own fallback.
import { getFileIcon } from './icons';
// The 500 ms refresh thread (src/fileRefresh.ts). This area owns its LIFETIME -
// the thread runs only while the area is extended - and it registers the two
// panels it builds itself (a rendered markdown document and an image viewer).
// TEXT tabs are NOT registered here: their surface registers itself from inside
// openFileEditor / openVimTextPane, which is also what covers the floating
// dialogs opened by openModal.
import { registerRefreshTarget, setFileRefreshActive } from './fileRefresh';
// COMMAND LINE MODE: the other thing this area can show. The pane is an
// xterm.js terminal driven over IPC by src/cmdSession.ts (pipes, no pty), so a
// build can be run beside the files it produces. Mounting it here keeps the
// mode switch, the header buttons and the panel host in one place.
import { openCmdPane } from './cmdPane';
import type { CmdPaneHandle } from './cmdPane';

// ---------------------------------------------------------------------------
// Renderer bridge used by the file path box
// ---------------------------------------------------------------------------

/**
 * The subset of window.axle the path box needs.
 *
 * Declared here, exactly like FilesBridge in src/filesTab.ts, so this renderer
 * module stays free of imports from src/common/common.ts: that module pulls in
 * fs and ssh2, which a sandboxed renderer must never load.
 */
interface ViewSpaceBridge {
  // NOTE: `findFiles` used to be declared here. It moved to src/pathBox.ts
  // (PathBoxBridge) when the searchable path box became ONE shared control: the
  // box mounted by this area, by the code editor and by the image preview is
  // the same object, so exactly one module owns the query and its base
  // directory. What stays here are the READ methods openSearchResult needs
  // after a match is picked - plus the CLASSIFIER that tells it which one to
  // use.
  /**
   * Ask MAIN what kind of file this is: 'image', 'text', or neither.
   *
   * Only main can sniff bytes - this module must not import
   * src/common/common.ts, which pulls in fs and ssh2 - so the extension tables
   * mirrored in this file are blind to a text file whose extension is unlisted
   * or absent (Makefile, .gitignore, README, ...). This channel runs the
   * byte-sniffing classifier in main and is therefore the AUTHORITY on whether
   * a picked search result can be opened at all.
   *
   * OPTIONAL on purpose: a bridge that does not offer it simply leaves the
   * mirrored tables in charge, exactly as before this channel existed.
   */
  canViewFile?(
    filePath: string,
    modelName?: string
  ): Promise<{ viewable: boolean; kind?: 'image' | 'text' | ''; reason?: string; }>;
  /** Read a file as RAW text (no code fence) so a view-only tab can show it. */
  readFileRaw(
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; content?: string; error?: string; }>;
  /** Read an image as base64 plus its MIME type so a data: URI can be built. */
  readImageFile(
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; base64?: string; mimeType?: string; error?: string; }>;
}

/** Read the bridge (it may be undefined during early startup). */
function getBridge(): Partial<ViewSpaceBridge> | undefined {
  return (window as unknown as { axle?: Partial<ViewSpaceBridge> }).axle;
}

// ---------------------------------------------------------------------------
// File path box: constants and state
// ---------------------------------------------------------------------------

/**
 * The SHARED searchable path box in this area's header (src/pathBox.ts).
 *
 * It is the SAME control the code editor's path line and the image preview's
 * path line mount: the active file's path, with a magnifier INSIDE the box on
 * its right that turns the box into a file-search field and, pressed again,
 * back into the plain non-editable path. The debounce, the query, the dropdown,
 * the keyboard handling and the "leave search mode on an outside click" rule all
 * live in that module, so this one only forwards the active path to it.
 *
 * Null until ensureDom() has resolved the markup.
 */
let pathBox: PathBoxHandle | null = null;

// NOTE: the directory-of-a-path helper moved into src/pathBox.ts, which now owns
// the search base directory (host callback, else the current file's directory,
// else the active model's working directory). baseNameOf below is still used by
// openSearchResult, so it stays.

/** Last path segment, used as the display name of a match. */
function baseNameOf(filePath: string): string {
  const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return cut >= 0 ? filePath.slice(cut + 1) : filePath;
}

/**
 * Which viewer a file needs.
 *
 *   'text'      Monaco, read-only or editable (code, JSON, plain text, ...)
 *   'image'     the picture viewer (raster images and SVG bytes)
 *   'markdown'  RENDERED markdown: the .md source is turned into formatted
 *               HTML by the shared markdown-it configuration (src/markdown.ts)
 *               instead of being shown as source in Monaco. The 'View' action
 *               asks for this kind; 'Edit' still opens the same file as 'text'
 *               so the source stays editable.
 */
export type ViewFileKind = 'text' | 'image' | 'markdown';

/** A file to show, with its payload already loaded by the caller. */
export interface ViewSpaceEntry {
  /** Full path; also the tab identity and the tooltip. */
  filePath: string;
  /** Display name shown on the tab and in the viewer header. */
  fileName: string;
  /** Viewer to use. Only 'text' and 'image' are accepted. */
  kind: ViewFileKind;
  /** Text files: open view-only instead of editable. */
  readOnly?: boolean;
  /**
   * Text files: the initial buffer.
   * Markdown files: the .md SOURCE, which this area renders to formatted HTML.
   */
  content?: string;
  /** Text files: persist the edited buffer (omitted for view-only tabs). */
  save?: (content: string) => Promise<FileEditorSaveResult>;
  /** Image files: MIME type and base64 payload. */
  mimeType?: string;
  base64?: string;
}

// ---------------------------------------------------------------------------
// Renderer-local mirror of the file classifier in src/common/common.ts
// ---------------------------------------------------------------------------

/** Extensions that carry no grammar but are still plain text (mirrors common). */
const PURE_TEXT_EXTENSIONS = new Set<string>([
  '.txt', '.text', '.log', '.csv', '.tsv', '.ini', '.cfg', '.conf',
  '.properties', '.env', '.toml', '.rst', '.nfo', '.list', '.diff', '.patch'
]);

/** Structured-text extensions handled as text rather than as images. */
const STRUCTURED_TEXT_EXTENSIONS = new Set<string>([
  '.json', '.xml', '.dtd', '.xsd', '.html', '.htm', '.css', '.md', '.markdown',
  '.yaml', '.yml', '.svg'
]);

/** Code extensions the text viewer can highlight. */
const CODE_EXTENSIONS = new Set<string>([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.py',
  '.java', '.go', '.rs', '.rb', '.php', '.cs', '.kt', '.kts', '.swift',
  '.scala', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.sql',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.scss', '.less'
]);

/** Raster image extensions: bytes that only a picture viewer can draw. */
const RASTER_IMAGE_EXTENSIONS = new Set<string>([
  '.png', '.apng', '.jpg', '.jpeg', '.jpe', '.jfif', '.gif', '.bmp',
  '.webp', '.tif', '.tiff', '.ico', '.cur', '.avif', '.heic', '.heif'
]);

/**
 * Extensions that are markup but that the main process ALSO serves as a
 * picture, because axl:readImageFile whitelists them (see main.ts,
 * IMAGE_VIEW_EXTRA_EXTENSIONS). SVG is the only member.
 *
 * An SVG is therefore BOTH things at once: its source is XML text Monaco can
 * edit, and its bytes are an image the preview viewer can draw. The caller's
 * requested kind decides which one it gets - see openInViewSpace.
 */
const PICTURE_ONLY_IMAGE_EXTENSIONS = new Set<string>(['.svg']);

/** Either path separator, so Windows and POSIX paths both work. */
const PATH_SEPARATOR = /[\\/]/;

/** Lower-cased extension of a path or file name, dot included. */
function extensionOf(filePath: string): string {
  const base = filePath.split(PATH_SEPARATOR).pop() || filePath;
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

/**
 * True when the extension names a RASTER image: bytes only a picture viewer
 * can make sense of.
 *
 * This is the NARROW half of {@link isImageFilePath}: it deliberately leaves
 * SVG out, because an SVG is also XML text that Monaco can open, edit and save.
 * Callers that must refuse a file it cannot possibly render as characters (the
 * text branch of {@link openInViewSpace}) test THIS one, while callers asking
 * 'is there a picture here?' test the union below.
 */
export function isRasterImagePath(filePath: string): boolean {
  return RASTER_IMAGE_EXTENSIONS.has(extensionOf(filePath));
}

/**
 * True when this area can draw the file as a PICTURE.
 *
 * That is any raster image, plus SVG: the main process serves SVG bytes
 * through axle:readImageFile (see IMAGE_VIEW_EXTRA_EXTENSIONS in main.ts), so
 * the image viewer can render it even though its source is XML.
 */
export function isImageFilePath(filePath: string): boolean {
  return isRasterImagePath(filePath) || PICTURE_ONLY_IMAGE_EXTENSIONS.has(extensionOf(filePath));
}

/**
 * True when this area can show the file as TEXT.
 *
 * SVG is included on purpose: its source is an XML document, so the text
 * editor can open and edit it. A file may therefore be BOTH text and image
 * (SVG is the one case today); which one it becomes is the caller's choice.
 */
export function isTextFilePath(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return (
    CODE_EXTENSIONS.has(ext) ||
    STRUCTURED_TEXT_EXTENSIONS.has(ext) ||
    PURE_TEXT_EXTENSIONS.has(ext)
  );
}

/**
 * True when this area can RENDER the file as formatted markdown.
 *
 * Only .md and .markdown: those are the extensions whose whole purpose is to
 * be rendered, so the 'View' action turns them into formatted HTML (headings,
 * lists, tables, highlighted code) instead of showing the source. They stay in
 * STRUCTURED_TEXT_EXTENSIONS as well, because isTextFilePath must keep saying
 * yes for them: 'Edit' still opens a .md file as editable source in Monaco.
 */
export function isMarkdownFilePath(filePath: string): boolean {
  const ext = extensionOf(filePath);
  return ext === '.md' || ext === '.markdown';
}

/**
 * The PREFERRED viewer for a file: 'image', 'text', or an empty verdict when
 * this area cannot show it at all.
 *
 * When a file qualifies for both (SVG), 'image' wins so this verdict agrees
 * with the main process in main.ts, which labels an SVG as an image - the
 * picture is what the user expects from a bare View request. Callers that want
 * a specific viewer should ask {@link isImageFilePath} / {@link isTextFilePath}
 * instead of comparing this single label.
 *
 * A file with an UNKNOWN extension yields the empty verdict: the main-process
 * classifier in common.ts sniffs those bytes, but this renderer module cannot,
 * so it defers to the verdict the caller already obtained instead of guessing.
 */
export function classifyViewFile(filePath: string): ViewFileKind | '' {
  // Markdown FIRST: a .md file is also a text file (its source is editable),
  // but the PREFERRED way to show it is the rendered document. The 'View'
  // action reads this verdict, so without this branch a README would open as
  // source in Monaco - which is exactly the behaviour being fixed here.
  if (isMarkdownFilePath(filePath)) return 'markdown';
  if (isImageFilePath(filePath)) return 'image';
  if (isTextFilePath(filePath)) return 'text';
  return '';
}

// ---------------------------------------------------------------------------
// Module state
// ---------------------------------------------------------------------------

/**
 * Share of the main split (#main) the area takes on its FIRST reveal.
 *
 * The three-way contract is 30% chat / 45% view space / 25% dock. Only this
 * area and the dock are given an explicit width; the left column is the flex
 * filler (flex:3 in src/styles.css) that absorbs whatever is left, so asking
 * for 45% here while the dock keeps its 25% is what makes the chat land on
 * 30% with no width ever being written to the column.
 *
 * It is a FRACTION rather than a pixel size so the reveal is proportional on
 * any window size, matching how src/rightWorkspace.ts tracks the dock. The
 * stylesheet repeats the same 45% as the pre-JS default (see .view-space in
 * src/workingDir.css).
 */
const DEFAULT_WIDTH_FRACTION = 0.45;
/** Never narrower than this, or a tab strip becomes unusable. */
const MIN_WIDTH = 320;
/**
 * Always leave this much room for the chat and the right dock together. The
 * clamp is applied against the split width, so it also keeps the left column
 * from being squeezed to nothing on a narrow window.
 */
const MIN_REMAINING = 420;

/** One open file: its tab button, its panel and the live viewer inside it. */
interface ViewTab {
  /** Identity: kind + mode + path, so View and Edit of one file differ. */
  key: string;
  filePath: string;
  fileName: string;
  kind: ViewFileKind;
  readOnly: boolean;
  /** Retained so the header action can re-open this file in a modal dialog. */
  entry: ViewSpaceEntry;
  /**
   * The text this tab's buffer was last PERSISTED as, carried across a vim-view
   * toggle.
   *
   * Switching between Monaco and the vim pane REPLACES the surface, and the new
   * one is seeded with the live buffer. Without the matching baseline it would
   * treat those already-edited bytes as saved, drop the unsaved marker and give
   * the user no way to persist the edits. Undefined means 'the buffer is clean',
   * which is what a freshly opened tab reports.
   */
  savedContent?: string;
  /**
   * True while a vim toggle is swapping this tab's surface.
   *
   * Disposing the old viewer calls its onClose, which normally lands in
   * handleViewerClosed and REMOVES the tab - so a remount would tear down the
   * tab it is rebuilding. While this flag is set, the close is ignored.
   */
  remounting?: boolean;
  tabEl: HTMLButtonElement;
  panelEl: HTMLDivElement;
  /**
   * Live viewer handle; null until the viewer has been mounted.
   *
   * A TEXT tab holds a Monaco editor, whose `getContent` reports the buffer as
   * it is RIGHT NOW (see FileEditorHandle in src/fileEditor.ts); that is what
   * the header's dialog action hands to the floating editor, so a toggled file
   * carries its unsaved edits with it. `getSavedContent` is its counterpart -
   * the text that buffer was last PERSISTED as - and is handed over as well, so
   * the dialog knows the edits are still unsaved and keeps its Save button
   * enabled instead of mistaking the incoming buffer for a saved state.
   *
   * The flow is a ROUND TRIP, because a save can happen on either side: the
   * dialog reports its successful saves through FileEditorOptions.onSaved and
   * this tab adopts them with `markSaved`, so the unsaved marker and the
   * discard prompt disappear from a tab whose text is already on disk. Without
   * it the tab would keep comparing its buffer against the pre-toggle baseline
   * and claim changes that were saved in the dialog.
   *
   * An IMAGE tab holds a viewer with no text to read (and no baseline to
   * compare), so every member below except close is OPTIONAL and only the text
   * branch ever calls them.
   */
  handle: {
    close: () => void;
    getContent?: () => string;
    getSavedContent?: () => string;
    markSaved?: (content: string) => void;
    /**
     * Put the keyboard back inside this viewer.
     *
     * Optional for the same reason getContent and friends are: a markdown
     * document and an image have nothing to type into, so their handles do not
     * implement it. Both TEXT surfaces do (VimTextPaneHandle.focus and
     * FileEditorHandle.focus), which is what lets the view space hand the
     * keyboard BACK to the buffer after the tab strip or the header took it -
     * see the Escape listener in ensureDom().
     */
    focus?: () => void;
    /**
     * Swap the picture an IMAGE tab is drawing, without remounting the viewer.
     *
     * Optional for the same reason getContent and friends are: only the image
     * viewer implements it, and the text surfaces never will. It is used by the
     * 500 ms refresh thread (src/fileRefresh.ts) so a picture rewritten on disk
     * - a screenshot an agent task just saved over, say - appears in the tab
     * that is already open on it, instead of only the next time it is opened.
     */
    updateImage?: (mimeType: string, base64: string) => void;
  } | null;
  /**
   * Teardown of this tab's registration with the 500 ms refresh thread
   * (src/fileRefresh.ts), or undefined while it is not registered.
   *
   * Only MARKDOWN and IMAGE tabs own one: a text tab's surface registers
   * ITSELF from inside openFileEditor / openVimTextPane, so its subscription is
   * cancelled by that viewer when the tab closes it - registering again here
   * would make the thread read the same path twice per tick.
   */
  unsubscribeRefresh?: () => void;
  /**
   * The rendered markdown document, once mounted.
   *
   * The refresh thread re-renders THIS element in place when the .md source
   * changes on disk, because a markdown tab has no editor to hand the text to -
   * what it shows is HTML, not a buffer. Held on the tab so the ticker can find
   * it after mountViewer has returned.
   */
  markdownEl?: HTMLElement;
}

let rootEl: HTMLElement | null = null;
let tabsEl: HTMLElement | null = null;
let panelsEl: HTMLElement | null = null;
let modalBtn: HTMLButtonElement | null = null;
/** Header toggle that switches this area's text surfaces into vim mode. */
let vimBtn: HTMLButtonElement | null = null;
let closeBtn: HTMLButtonElement | null = null;
let resizerEl: HTMLElement | null = null;
/** Header toggle that switches this area between file tabs and the command line. */
let cmdBtn: HTMLButtonElement | null = null;

const tabs: ViewTab[] = [];
let activeKey: string | null = null;
let wired = false;

// ---------------------------------------------------------------------------
// CMD MODE: the command line, the other thing this area can show
// ---------------------------------------------------------------------------

/**
 * Which of the area's two faces is on screen.
 *
 *   'file'  the file tabs (the original behaviour; the default)
 *   'cmd'   the embedded command line, with the tab strip hidden
 *
 * The mode is a property of the AREA, not of a tab: switching to 'cmd' hides
 * every tab's panel without discarding any tab, and switching back shows the
 * active one again. That is what makes the toggle cheap and lossless - a
 * half-edited buffer neither reloads nor prompts when the command line is
 * glanced at.
 */
let viewMode: 'file' | 'cmd' = 'file';

/** The live command pane, or null while cmd mode has not been mounted. */
let cmdPane: CmdPaneHandle | null = null;
/** The xterm host element; ONE per area, removed when cmd mode is left. */
let cmdPanelEl: HTMLDivElement | null = null;

/**
 * Directory the command line starts in, supplied by src/renderer.ts.
 *
 * The renderer owns the model/working-directory relationship (it is what
 * listens to a cd and to a model switch), so this module asks instead of
 * importing it: a provider keeps the dependency arrow pointing one way, the
 * same trick the path box uses for its search base.
 */
let cmdWorkingDirProvider: (() => string | undefined) | null = null;

/**
 * Register how to resolve the command line's starting directory.
 *
 * Called once from src/renderer.ts. The provider is evaluated on EVERY open, so
 * a cd performed after startup is picked up by the next cmd session instead of
 * the directory that was current when the module loaded.
 */
export function setViewSpaceWorkingDirProvider(provider: () => string | undefined): void {
  cmdWorkingDirProvider = provider;
}

/** Current working directory for a new session (empty when unresolved). */
function resolveCmdWorkingDir(): string | undefined {
  if (!cmdWorkingDirProvider) return undefined;
  try {
    return cmdWorkingDirProvider();
  } catch {
    return undefined;
  }
}

/**
 * The command-line glyph: a terminal prompt - a chevron and the cursor bar.
 *
 * Drawn as path data rather than an imported icon because buildIcon() below
 * wraps paths in this module's own 16x16 / 1.5-stroke shell, exactly like the
 * vim and modal glyphs beside it, so the three header buttons read as one set.
 */
const ICON_CMDLINE = ['M3.2 4.6 6.9 8 3.2 11.4', 'M8.4 11.4h4.4'];

/** Tooltip / accessible name of the command-line toggle. */
const CMD_BUTTON_LABEL = 'Command line';

/** Current pixel width of the area (0 = never sized, use the stylesheet). */
let widthPx = 0;

// ---------------------------------------------------------------------------
// DOM wiring
// ---------------------------------------------------------------------------

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Floating-window glyph for the header's ONE-SHOT 'open in a dialog' action.
 * The docked/pressed counterpart is gone: the action never latches, so a single
 * icon describes it in every state.
 */
const ICON_FLOATING = ['M2.5 4.5h7v5h-7z', 'M11 7.5h2.5v6h-8v-2.5'];

/** Tooltip and accessible name of that action (mirrored in src/index.html). */
const MODAL_BUTTON_LABEL = 'Open the active file in a modal dialog';

/* VIM LOGO: the artwork and its builder now live in src/vimTextPane.ts (the
   surface this header switches text tabs into) and are imported at the top of
   this file as buildVimLogoSvg. Keeping one copy there means the whole vim
   feature ships as a single unit and nothing here has to carry SVG markup. */

/** Tooltip of the vim toggle, in both states (it names the state it switches TO). */
const VIM_BUTTON_LABEL = 'Toggle vim view for this model';

/** Build a small stroke icon from path data, matching the viewer headers. */
const buildIcon = (paths: string[]): SVGSVGElement => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const pathEl = document.createElementNS(SVG_NS, 'path');
    pathEl.setAttribute('d', d);
    pathEl.setAttribute('fill', 'none');
    pathEl.setAttribute('stroke', 'currentColor');
    pathEl.setAttribute('stroke-width', '1.5');
    pathEl.setAttribute('stroke-linecap', 'round');
    pathEl.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(pathEl);
  }
  return svg;
};

// ---------------------------------------------------------------------------
// Vim view: per-model toggle
// ---------------------------------------------------------------------------

/**
 * Is vim view on for this model tab?
 *
 * An absent map entry is OFF, so a model that has just been activated - and
 * every model after a restart, when the map is empty again - starts in plain
 * view/edit mode. A null model has no tab to belong to and is therefore OFF.
 */
function isVimViewEnabled(modelName: string | null): boolean {
  if (!modelName) return false;
  return vimViewByModel.get(modelName) === true;
}

/**
 * Paint the header toggle to match the ACTIVE model's vim state.
 *
 * aria-pressed is what carries the state, exactly as a real toggle button
 * should: it drives the pressed styling in src/workingDir.css (.view-space-vim
 * [aria-pressed="true"]) and tells assistive technology that the control
 * latches, unlike the one-shot modal button beside it.
 */
function syncVimButton(): void {
  if (!vimBtn) return;
  const on = isVimViewEnabled(currentModelName);
  vimBtn.classList.toggle('active', on);
  vimBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  vimBtn.title = on
    ? 'Vim view is on \u2014 click for plain view'
    : VIM_BUTTON_LABEL + ' (currently plain view)';
}

/**
 * Swap ONE text tab's surface, carrying its buffer and its dirty baseline.
 *
 * The tab keeps its identity, its position and its unsaved edits: only the
 * widget drawing the buffer changes, from Monaco to the vim pane (or back).
 * The live text is read BEFORE the old surface is disposed, because a disposed
 * editor reports ''.
 *
 * Two details make the swap invisible to the user:
 *   - the outgoing editor is marked saved with its own live text first, so its
 *     close() does not treat this internal disposal as a discard and prompt;
 *   - the carried baseline (getSavedContent) is re-applied to the new surface,
 *     so a buffer that was dirty stays dirty, with Save still available.
 */
function remountTextTab(tab: ViewTab): void {
  const handle = tab.handle;
  const live = handle?.getContent?.();
  const liveText = typeof live === 'string' ? live : (tab.entry.content ?? '');
  const baseline = handle?.getSavedContent?.();

  // Keep the entry in step with the buffer: openModal's fallback path and a
  // later re-render must see the text the user is actually looking at.
  tab.entry.content = liveText;
  tab.savedContent =
    typeof baseline === 'string' && baseline !== liveText ? baseline : undefined;

  tab.handle = null;
  if (handle) {
    // Clear the outgoing surface's dirty state so its close() is a silent
    // disposal rather than a 'discard these changes?' prompt. The edits are
    // not lost: they travel to the new surface below, baseline included.
    handle.markSaved?.(liveText);
    tab.remounting = true;
    try {
      handle.close();
    } finally {
      tab.remounting = false;
    }
  }

  mountViewer(tab);
  // Mount fires onDirtyChange only on a TRANSITION, so restate the marker from
  // the baseline the tab is carrying.
  setTabDirty(tab, tab.savedContent !== undefined);
}

/**
 * Re-mount every TEXT tab in the other surface.
 *
 * Markdown tabs are left alone: they render a document rather than a buffer,
 * and an image tab has nothing to edit, so neither has a vim counterpart. The
 * list is copied first because a surface that closes itself could otherwise
 * mutate it while it is being walked.
 */
function remountTextTabs(): void {
  for (const tab of tabs.slice()) {
    if (tab.kind !== 'text') continue;
    remountTextTab(tab);
  }
}

/**
 * Header action: flip vim view for the ACTIVE model tab.
 *
 * The state is per model and lives only in this module's map, so switching to
 * another model shows THAT model's own choice and a restart starts plain. The
 * flip is applied to every open text tab of this model at once, so the viewer
 * and the editor of a file never disagree, and the floating dialog inherits it
 * through openModal.
 */
function toggleVimView(): void {
  const model = currentModelName;
  if (!model) return;
  const next = !isVimViewEnabled(model);
  vimViewByModel.set(model, next);
  syncVimButton();
  remountTextTabs();
}

// ---------------------------------------------------------------------------
// Cmd mode
// ---------------------------------------------------------------------------

/**
 * Repaint the header to match the mode on screen.
 *
 * In cmd mode the tab strip is HIDDEN and the command line's own header row
 * takes the width, so the file tabs really do disappear (they are only hidden,
 * not closed: switching back restores every tab, unsaved edits included). The
 * path box belongs to a FILE, so it is hidden in cmd mode as well - cmd mode is
 * not about a file - while the action buttons stay put so the way back is in
 * the same place.
 *
 * aria-pressed on the toggle is what carries the state, exactly like the vim
 * button: the pressed styling lives in src/workingDir.css
 * (.view-space-cmd-toggle[aria-pressed="true"]).
 */
function syncModeUi(): void {
  const cmd = viewMode === 'cmd';

  if (tabsEl) {
    tabsEl.classList.toggle('hidden', cmd);
  }

  if (rootEl) {
    rootEl.classList.toggle('cmd-mode', cmd);
  }

  if (cmdBtn) {
    cmdBtn.classList.toggle('active', cmd);
    cmdBtn.setAttribute('aria-pressed', cmd ? 'true' : 'false');
    cmdBtn.title = cmd
      ? CMD_BUTTON_LABEL + ' is on \u2014 click for file tabs'
      : CMD_BUTTON_LABEL + ' (currently file tabs)';
  }

  // The path box describes the active FILE, and there is none in cmd mode.
  if (cmd) {
    if (pathBox) pathBox.exitSearch();
    const box = rootEl ? rootEl.querySelector('.path-box-header') : null;
    if (box) box.classList.add('hidden');
  } else {
    const box = rootEl ? rootEl.querySelector('.path-box-header') : null;
    if (box) box.classList.remove('hidden');
    updatePathBox();
  }
}

/**
 * Dispose the command pane if one is mounted, releasing its session.
 *
 * Every teardown path uses this: leaving cmd mode, closing the area, changing
 * the working directory and switching models. The IPC session dies with the
 * pane, so no build keeps running behind a view that is no longer shown.
 */
function disposeCmdPane(): void {
  if (cmdPane) {
    const pane = cmdPane;
    cmdPane = null;
    try {
      pane.dispose();
    } catch {
      // Disposal is best effort; the session is stopped inside anyway.
    }
  }
  if (cmdPanelEl) {
    cmdPanelEl.remove();
    cmdPanelEl = null;
  }
}

/**
 * Show the command line, mounting the pane on first use.
 *
 * The pane is mounted into its own panel appended to #view-space-panels, so it
 * shares the stacking rules (position:absolute; inset:0) with the file panels
 * rather than inventing a second layout. Every file panel is hidden for as long
 * as cmd mode is on; nothing is disposed.
 */
function mountCmdPane(): void {
  if (!panelsEl) return;

  if (!cmdPanelEl) {
    cmdPanelEl = document.createElement('div');
    cmdPanelEl.className = 'view-space-panel view-space-panel-cmd';
    panelsEl.appendChild(cmdPanelEl);
  }
  cmdPanelEl.style.display = 'block';

  if (!cmdPane) {
    cmdPane = openCmdPane({
      parent: cmdPanelEl,
      cwd: resolveCmdWorkingDir()
    });
  } else {
    // Re-entering cmd mode: the pane survived its own session, so simply put
    // the keyboard back and re-measure the terminal for the new width.
    cmdPane.refit();
    cmdPane.focus();
  }
}

/**
 * Switch this area between its two faces.
 *
 * 'file' restores the tab strip and the active tab's panel; 'cmd' hides every
 * file panel and shows the command line. The area is revealed in both
 * directions, so a caller can switch from a closed area with one call.
 */
function setViewMode(mode: 'file' | 'cmd'): void {
  if (!ensureDom()) return;

  viewMode = mode;

  if (mode === 'cmd') {
    // Reveal first: the terminal measures its host, and a hidden panel would
    // hand it a zero-sized box.
    show();
    for (const tab of tabs) {
      tab.panelEl.style.display = 'none';
    }
    mountCmdPane();
    syncModeUi();
    return;
  }

  // Leaving cmd mode: the pane and its session go away, the file panels come
  // back exactly as they were.
  disposeCmdPane();
  syncModeUi();

  const active = activeKey ? tabs.find((t) => t.key === activeKey) : undefined;
  if (active) {
    activate(active.key);
  } else {
    hideIfEmpty();
  }
}

/**
 * Header toggle: flip between the file tabs and the command line.
 *
 * Clicking it while the area is CLOSED opens straight into cmd mode, because a
 * toggle that did nothing until a file was opened would be a dead control.
 */
function toggleCmdView(): void {
  if (!ensureDom()) return;
  setViewMode(viewMode === 'cmd' ? 'file' : 'cmd');
}

/**
 * Open the view space directly in cmd mode.
 *
 * Public entry point for the '<<' button in the Files tab
 * (src/filesTab.ts -> setFilesCmdOpenHandler): it reveals this area and shows
 * the command line, whatever mode the area was in. Unlike the header toggle
 * this never closes anything - the button is a request to SEE the command
 * line, not a switch.
 */
export function openCmdViewSpace(): void {
  if (!ensureDom()) return;
  setViewMode('cmd');
}

/** True when the command line is the face currently on screen. */
export function isCmdViewOpen(): boolean {
  return viewMode === 'cmd' && !!rootEl && !rootEl.classList.contains('hidden');
}

/**
 * Resolve the markup from src/index.html and install the one-time listeners.
 *
 * Returns false when the area is absent (an older index.html), in which case
 * every public entry point degrades to not handled and the caller keeps its
 * modal behaviour.
 */
function ensureDom(): boolean {
  if (wired) return true;
  const root = document.getElementById('view-space');
  const tabStrip = document.getElementById('view-space-tabs');
  const panelHost = document.getElementById('view-space-panels');
  if (!root || !tabStrip || !panelHost) return false;

  rootEl = root;
  tabsEl = tabStrip;
  panelsEl = panelHost;
  modalBtn = document.getElementById('view-space-modal') as HTMLButtonElement | null;
  closeBtn = document.getElementById('view-space-close') as HTMLButtonElement | null;
  resizerEl = root.querySelector('.view-space-resizer');

  if (closeBtn) closeBtn.addEventListener('click', () => closeViewSpace());
  if (modalBtn) {
    // ONE-SHOT action, never a toggle: it opens the active file in a floating
    // dialog and changes nothing about this area or about the button itself.
    // aria-pressed is stripped (an older index.html may still carry it) so no
    // pressed styling can apply, however many times the button is clicked.
    modalBtn.appendChild(buildIcon(ICON_FLOATING));
    modalBtn.title = MODAL_BUTTON_LABEL;
    modalBtn.setAttribute('aria-label', MODAL_BUTTON_LABEL);
    modalBtn.removeAttribute('aria-pressed');
    modalBtn.addEventListener('click', () => openActiveInModal());
  }
  if (resizerEl) resizerEl.addEventListener('mousedown', onResizerMouseDown);

  // ---- Ctrl+P: start the file search of the visible path box ----
  // Inside the view space, Ctrl+P means 'find a file', not 'print'. The
  // listener is installed ONCE, here, and uses the CAPTURE phase so Monaco
  // (whose own key handling listens on its textarea) can never consume the
  // shortcut first.
  document.addEventListener('keydown', (ev: KeyboardEvent) => {
    // Ctrl+P only - not Ctrl+Shift+P / Ctrl+Alt+P, which editors use for
    // other commands. Meta is accepted so the gesture also works on macOS.
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey) return;
    if (ev.key !== 'p' && ev.key !== 'P') return;

    // Nothing to search when the area is closed.
    if (!rootEl || rootEl.classList.contains('hidden')) return;

    // A text box OUTSIDE this area (the chat input) keeps its own meaning for
    // the shortcut; only the area's own surfaces hand it over to the search.
    const target = ev.target as HTMLElement | null;
    if (target && !rootEl.contains(target)) {
      const tag = target.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || target.isContentEditable) return;
    }

    // Open the box that is actually on screen. preventDefault only when a box
    // was found, so the shortcut is never swallowed for nothing.
    if (rootEl && enterSearchInVisiblePathBox(rootEl)) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);

  // ---- Escape on the CHROME: hand the keyboard back to the buffer ----
  //
  // Clicking a tab focuses the tab BUTTON, so the next keydown's target is the
  // tab and its event bubbles through the strip to document - it never passes
  // through the editor surface. A vim pane (src/vimTextPane.ts) reacts to keys
  // on ITS OWN surface and re-asserts the focus there, so it never saw the key
  // at all: the caret stopped being drawn, the tab kept the focus ring, and
  // <Esc> could not put the cursor back. That is the reported symptom.
  //
  // The fix is to treat Escape on the CHROME as 'give the keyboard back'. The
  // listener is on the area's root, so it only sees keys pressed while the view
  // space (not a floating dialog on document.body) is being used, and it stays
  // out of the way whenever the key already landed inside the active panel -
  // there the viewer's own handling is authoritative (the vim pane stops the
  // event itself, and Monaco has its own Escape bindings).
  //
  // Not preventDefault()ed for anything else, and not for a tab with no focus
  // to give: a markdown document and an image viewer have nothing to type into,
  // so their handles simply do not implement focus().
  root.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape') return;
    if (!rootEl || rootEl.classList.contains('hidden')) return;
    const target = ev.target as Node | null;
    if (!target || !root.contains(target)) return;

    // Already inside the editor: the viewer owns this key.
    const active = activeKey ? tabs.find((tab) => tab.key === activeKey) : undefined;
    if (active && active.panelEl.contains(target)) return;
    if (!active || !active.handle) return;
    if (typeof active.handle.focus !== 'function') return;

    ev.preventDefault();
    ev.stopPropagation();
    active.handle.focus();
  });

  // VIM VIEW TOGGLE: inserted immediately LEFT of the modal button, so the
  // header reads [tabs ...] [path box] [vim] [modal] [close]. Built here rather
  // than in src/index.html for the same reason the modal glyph is: the icon is
  // path data and the state lives in this module. A TOGGLE, unlike its
  // neighbour - it latches (aria-pressed) for as long as the active model has
  // vim view on.
  if (modalBtn) {
    vimBtn = document.createElement('button');
    vimBtn.type = 'button';
    vimBtn.className = 'view-space-btn view-space-vim';
    vimBtn.setAttribute('aria-pressed', 'false');
    // The builder reports null if the markup ever failed to parse; the button
    // keeps working on its title/aria-label alone in that case.
    const logoSvg = buildVimLogoSvg();
    if (logoSvg) vimBtn.appendChild(logoSvg);
    vimBtn.addEventListener('click', () => toggleVimView());
    const actions = modalBtn.parentElement;
    if (actions) actions.insertBefore(vimBtn, modalBtn);
  }

  // COMMAND LINE TOGGLE: inserted immediately LEFT of the vim button, so the
  // header reads [tabs ...] [path box] [cmd] [vim] [modal] [close]. Built here
  // for the same reason the vim glyph is: the icon is path data and the state
  // lives in this module. A TOGGLE like its neighbour - it latches
  // (aria-pressed) while the command line is the face on screen.
  if (modalBtn) {
    cmdBtn = document.createElement('button');
    cmdBtn.type = 'button';
    cmdBtn.className = 'view-space-btn view-space-cmd-toggle';
    cmdBtn.setAttribute('aria-pressed', 'false');
    cmdBtn.appendChild(buildIcon(ICON_CMDLINE));
    cmdBtn.addEventListener('click', () => toggleCmdView());
    const actions = modalBtn.parentElement;
    if (actions) {
      if (vimBtn) {
        actions.insertBefore(cmdBtn, vimBtn);
      } else {
        actions.insertBefore(cmdBtn, modalBtn);
      }
    }
  }

  updatePathBox();
  syncVimButton();
  syncModeUi();

  wired = true;
  return true;
}

// ---------------------------------------------------------------------------
// Presentation helpers
// ---------------------------------------------------------------------------

/**
 * Width of the main split (#main), the box the three columns share.
 *
 * The area is a direct child of #main, so its parent IS the split. Falls back
 * to the window width when the parent is missing or not laid out yet (a hidden
 * ancestor reports clientWidth 0), so the reveal always produces a usable size
 * instead of a zero-width panel.
 */
function getSplitWidth(): number {
  const splitEl = rootEl ? rootEl.parentElement : null;
  return splitEl && splitEl.clientWidth > 0 ? splitEl.clientWidth : window.innerWidth;
}

/**
 * Reveal the area, sizing it on the very first show.
 *
 * FIRST reveal: the area takes DEFAULT_WIDTH_FRACTION of the split (45%). The
 * dock keeps its own 25% and the left column is the flex filler, so the chat
 * lands on the remaining 30% - the 30/45/25 layout - without this module ever
 * writing a width to the left column.
 *
 * LATER reveals: the width the user dragged to is restored, so closing and
 * reopening the area does not undo their layout. widthPx stays 0 until either
 * path has sized the area.
 */
function show(): void {
  if (!rootEl) return;
  const firstReveal = widthPx <= 0;
  rootEl.classList.remove('hidden');
  applyWidth(
    firstReveal ? Math.round(getSplitWidth() * DEFAULT_WIDTH_FRACTION) : widthPx
  );
  // EXTENDING the area is what starts the 500 ms refresh thread
  // (src/fileRefresh.ts): every file on screen is re-read from disk from now
  // on, so a view cannot go stale while an agent task or a build rewrites it.
  //
  // Idempotent, and therefore safe on the path that brings an ALREADY-OPEN,
  // same-mode file to the front (openInViewSpace's early return): the thread is
  // already running, so the call changes nothing.
  setFileRefreshActive(true);
}

/**
 * Hide the area again once the last tab is gone.
 *
 * CMD MODE IS THE EXCEPTION: the command line is not a tab, so an area showing
 * it has nothing to close - collapsing it when a file tab was closed elsewhere
 * (a file deleted on disk, a dialog closing its tab) would take the running
 * build's pane with it. The command line keeps the area open on its own; only
 * leaving cmd mode with no tabs left collapses it.
 */
function hideIfEmpty(): void {
  if (!rootEl) return;
  if (viewMode === 'cmd') {
    return;
  }
  if (tabs.length === 0) {
    rootEl.classList.add('hidden');
    activeKey = null;
    // CLOSING the area destroys the refresh thread: with nothing on screen
    // there is no view to keep in step, and leaving the interval running would
    // keep reading files the user is no longer looking at. Clearing the flag
    // here (not only in closeViewSpace) is what covers the ordinary path of
    // closing the last tab.
    setFileRefreshActive(false);
    // Nothing is open any more, so the box must not keep describing a file
    // that is gone: leave search mode and fall back to its empty label.
    if (pathBox) pathBox.exitSearch();
    updatePathBox();
  }
}

/**
 * Clamp a candidate width to the area minimum and the space still available.
 *
 * The ceiling is measured against the SPLIT, not the window, because the split
 * is the box the three columns actually share: with the dock holding a fixed
 * share of it, a rail derived from the window would let the area push the chat
 * column (and the dock) out of the visible split. src/rightWorkspace.ts clamps
 * the dock against the same measurement, so both grips agree on the budget.
 *
 * Used by the 45% reveal and by every drag step, so the rail applies in both.
 */
function clampWidth(candidate: number): number {
  const maxAvailable = Math.max(MIN_WIDTH, getSplitWidth() - MIN_REMAINING);
  return Math.round(Math.min(Math.max(candidate, MIN_WIDTH), maxAvailable));
}

/** Apply a width in pixels, remembering the clamped value. */
function applyWidth(candidate: number): void {
  if (!rootEl) return;
  const width = clampWidth(candidate);
  widthPx = width;
  rootEl.style.width = width + 'px';
  // Pin the flex basis so the neighbours cannot squeeze the area back.
  rootEl.style.flex = '0 0 auto';
}

// ---------------------------------------------------------------------------
// Horizontal resize (left edge, mirrors #right-workspace)
// ---------------------------------------------------------------------------

let dragStartX = 0;
let dragStartWidth = 0;

function onResizerMouseDown(e: MouseEvent): void {
  if (!rootEl || e.button !== 0) return;
  dragStartX = e.clientX;
  dragStartWidth = rootEl.getBoundingClientRect().width;
  document.body.style.userSelect = 'none';
  window.addEventListener('mousemove', onResizerMouseMove);
  window.addEventListener('mouseup', onResizerMouseUp);
  e.preventDefault();
}

function onResizerMouseMove(e: MouseEvent): void {
  // The grip sits on the LEFT edge, so dragging left GROWS the area.
  applyWidth(dragStartWidth + (dragStartX - e.clientX));
}

function onResizerMouseUp(): void {
  document.body.style.userSelect = '';
  window.removeEventListener('mousemove', onResizerMouseMove);
  window.removeEventListener('mouseup', onResizerMouseUp);
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

/** Build the tab button and the empty panel that will hold the viewer. */
function createTabShell(entry: ViewSpaceEntry, readOnly: boolean): ViewTab {
  const key = entry.kind + '|' + (readOnly ? 'v' : 'e') + '|' + entry.filePath;

  const tabEl = document.createElement('button');
  tabEl.type = 'button';
  tabEl.className = 'view-space-tab';
  tabEl.title = entry.filePath;

  // The file-type mark, from the SAME artwork the right-dock Files tab paints
  // on its rows (src/icons.ts), so a tab is recognisable by the icon it had
  // in the tree it was opened from. It is a fixed 16px flex item, so it neither
  // competes with the label for width nor affects the label's ellipsis; the
  // unsaved-changes dot is a ::before on the LABEL, so it still lands between
  // this icon and the file name.
  //
  // innerHTML is safe and is how src/filesTab.ts injects the same strings:
  // getFileIcon() returns trusted static SVG built inside icons.ts and never
  // interpolates the file name into the markup.
  const iconEl = document.createElement('span');
  iconEl.className = 'view-space-tab-icon';
  iconEl.setAttribute('aria-hidden', 'true');
  iconEl.innerHTML = getFileIcon(entry.fileName, false);

  const labelEl = document.createElement('span');
  labelEl.className = 'view-space-tab-label';
  labelEl.textContent = entry.fileName;

  const tabClose = document.createElement('span');
  tabClose.className = 'view-space-tab-close';
  tabClose.textContent = '×';
  tabClose.title = 'Close this file';
  tabClose.setAttribute('role', 'button');
  tabClose.setAttribute('aria-label', 'Close ' + entry.fileName);

  // ICON FIRST, then the label, then the close marker. The previous edit built
  // the span but did not attach it, which would have left the artwork detached:
  // getFileIcon() would run on every tab and nothing would be painted.
  tabEl.appendChild(iconEl);
  tabEl.appendChild(labelEl);
  tabEl.appendChild(tabClose);

  const panelEl = document.createElement('div');
  panelEl.className = 'view-space-panel';
  panelEl.style.display = 'none';

  const tab: ViewTab = {
    key,
    filePath: entry.filePath,
    fileName: entry.fileName,
    kind: entry.kind,
    readOnly,
    entry,
    tabEl,
    panelEl,
    handle: null
  };

  // A PRESS ON A TAB MUST NOT MOVE THE KEYBOARD OFF THE BUFFER.
  //
  // Clicking a <button> focuses it, so the tab became the keydown target for
  // everything typed afterwards. The vim pane (src/vimTextPane.ts) handles keys
  // on its own SURFACE, so `h`, `j`, `:` and the rest never reached the engine:
  // the tab showed the focus ring and the caret sat still. Cancelling the
  // default of the PRESS is what stops that - the button never gains the focus
  // in the first place, so the editor keeps it and no key is rerouted.
  //
  // A press on the close marker is excluded: its own click handler is what
  // closes the tab, and swallowing the press there would make the X feel dead
  // on some platforms.
  tabEl.addEventListener('mousedown', (ev) => {
    if (ev.target === tabClose) return;
    ev.preventDefault();
  });

  tabEl.addEventListener('click', (ev) => {
    if (ev.target === tabClose) return;
    activate(key);
    // Even with the press cancelled above, hand the keyboard to the viewer that
    // just became visible. This covers the paths where the focus was ALREADY on
    // the tab strip (a keyboard or programmatic activation) and makes the click
    // itself the moment the caret comes back: no extra gesture, no Esc needed.
    // Only this CLICK path does it - activate() has several programmatic
    // callers (opening a file, restoring the area, remounting a surface) that
    // must not pull the keyboard out of the chat input.
    if (tab.handle && typeof tab.handle.focus === 'function') {
      tab.handle.focus();
    }
  });
  // A tab's X goes through the viewer so a dirty editable buffer still asks
  // before its edits are dropped.
  tabClose.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeTab(tab);
  });

  return tab;
}

/**
 * Paint the unsaved-changes marker on a tab.
 *
 * An embedded editor renders no title bar, so the dot that normally marks a
 * dirty buffer has nowhere to live; src/fileEditor.ts reports the state
 * through its onDirtyChange callback and it lands on the tab instead. The
 * caller passes `false` when a tab is closed, but the class would vanish with
 * the element anyway, so this stays cheap and idempotent.
 */
function setTabDirty(tab: ViewTab, dirty: boolean): void {
  tab.tabEl.classList.toggle('dirty', dirty);
  tab.tabEl.title = dirty
    ? tab.filePath + ' \u2014 unsaved changes'
    : tab.filePath;
}

/**
 * Make one tab the visible one.
 *
 * ACTIVATING A FILE ALWAYS MEANS FILE MODE. Opening a file (or clicking one of
 * its tabs) while the command line is on screen has to show that file, so cmd
 * mode is left here - its pane and session are released and the header repaints
 * - instead of leaving the tab hidden behind a terminal the user no longer
 * asked for.
 */
function activate(key: string): void {
  if (viewMode === 'cmd') {
    viewMode = 'file';
    disposeCmdPane();
    syncModeUi();
  }
  activeKey = key;
  for (const tab of tabs) {
    const isActive = tab.key === key;
    tab.panelEl.style.display = isActive ? 'block' : 'none';
    tab.tabEl.classList.toggle('active', isActive);
  }
  // Both viewers track their box themselves (Monaco through automaticLayout,
  // the image viewer through a ResizeObserver on its surface), so revealing a
  // panel is enough: no manual relayout call is needed here.

  // The path box always describes the ACTIVE file, so it follows the switch.
  updatePathBox();
}

/**
 * Mount the right viewer into a tab's panel.
 *
 * onClose is wired to handleViewerClosed rather than to closeTab, so a viewer
 * that closes ITSELF (its own header button) removes the tab without recursing
 * back into handle.close().
 */
function mountViewer(tab: ViewTab): void {
  const entry = tab.entry;
  // A TEXT tab has TWO interchangeable surfaces and the model's vim toggle
  // decides which one is mounted: the vim pane (src/vimTextPane.ts) while vim
  // view is on, Monaco otherwise. Both take the same options and return the
  // same handle, so nothing else in this module has to know which one it got -
  // the path box, the dirty dot and the modal action all keep working.
  //
  // `savedContent` is the baseline the tab carried across a toggle, and it is
  // what keeps a re-mounted surface honest about edits that are not on disk.
  if (tab.kind === 'text') {
    const shared = {
      fileName: entry.fileName,
      filePath: entry.filePath,
      content: entry.content ?? '',
      savedContent: tab.savedContent,
      readOnly: tab.readOnly,
      save: tab.readOnly ? undefined : entry.save,
      embedded: true,
      parent: tab.panelEl,
      onClose: () => handleViewerClosed(tab),
      // The embedded surface renders no title bar, so the unsaved-changes dot
      // is painted on this tab instead of inside the editor.
      onDirtyChange: (dirty: boolean) => setTabDirty(tab, dirty)
    };
    tab.handle = isVimViewEnabled(currentModelName)
      ? openVimTextPane(shared)
      : openFileEditor(shared);
    return;
  }

  // A MARKDOWN tab is a rendered DOCUMENT, not a buffer: the .md source is
  // turned into formatted HTML by the shared markdown-it configuration (the
  // same one the chat log uses), so headings, lists, tables, links and fenced
  // code look exactly as they do in a message. There is nothing to edit here -
  // 'Edit' on the same file still opens it as source in Monaco - so the handle
  // only has to remove the element when the tab closes.
  if (tab.kind === 'markdown') {
    const doc = document.createElement('div');
    doc.className = 'view-space-markdown';
    // The element lives on the TAB, not only inside this closure: the 500 ms
    // refresh thread re-renders it in place when the .md source changes on
    // disk, and it can only reach it through the tab. renderMarkdownInto owns
    // the actual render, so the first paint and every later refresh go through
    // the exact same code - a placeholder for an empty file included.
    tab.markdownEl = doc;
    renderMarkdownInto(tab, typeof entry.content === 'string' ? entry.content : '');
    tab.panelEl.appendChild(doc);
    tab.handle = {
      // Removing the element is only HALF of closing a viewer. The editor and
      // the image viewer report their own close through onClose, which lands in
      // handleViewerClosed -> removeTab and takes the tab button with it. A
      // handle that only cleared its DOM left the tab in the strip with an
      // empty panel behind it, which is the bug this fixes.
      close: () => {
        doc.remove();
        // handleViewerClosed nulls tab.handle BEFORE calling removeTab, and
        // removeTab re-reads that field before closing anything, so this
        // cannot recurse back into close().
        handleViewerClosed(tab);
      }
    };
    registerTabRefresh(tab);
    return;
  }

  tab.handle = openImageViewer({
    fileName: entry.fileName,
    filePath: entry.filePath,
    mimeType: entry.mimeType ?? 'image/png',
    base64: entry.base64 ?? '',
    embedded: true,
    parent: tab.panelEl,
    onClose: () => handleViewerClosed(tab)
  });
  registerTabRefresh(tab);
}

/**
 * Render markdown SOURCE into a tab's document element.
 *
 * Used both for the first paint (from mountViewer) and for every later refresh
 * (from the 500 ms thread), so the two can never disagree about how an empty
 * file is shown or how the source is converted. The source is also written back
 * onto `tab.entry.content`, which is what openModal hands to a floating dialog -
 * without that, toggling a refreshed tab into a dialog would show the text the
 * file had when the tab was opened.
 */
function renderMarkdownInto(tab: ViewTab, source: string): void {
  const doc = tab.markdownEl;
  if (!doc) {
    return;
  }

  // Keep the tab's snapshot in step with what is on screen: a later openModal
  // reads entry.content, so a stale copy would re-introduce the bug this
  // refresh exists to fix.
  tab.entry.content = source;

  // A placeholder keeps a genuinely empty file from looking broken.
  if (source.trim() === '') {
    doc.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'view-space-markdown-empty';
    empty.textContent = 'This markdown file is empty.';
    doc.appendChild(empty);
    return;
  }

  // renderMarkdownHtml escapes nothing on its own: markdown-it handles the
  // text, and the html:/linkify: options match the chat exactly.
  doc.innerHTML = renderMarkdownHtml(source);
}

/**
 * Join the 500 ms refresh thread on behalf of ONE tab.
 *
 * TEXT tabs are deliberately NOT registered here: their surface (Monaco or the
 * vim pane) registers itself from inside openFileEditor / openVimTextPane. That
 * is what also covers the floating dialogs opened by openModal, and registering
 * again here would make the thread read the same path twice per tick.
 *
 * Only the two panels this module builds itself need a host-side registration:
 * a rendered markdown document, which has no editor to hand text to, and an
 * image viewer, whose bytes are re-read rather than re-typed.
 */
function registerTabRefresh(tab: ViewTab): void {
  if (tab.kind === 'text') {
    return;
  }

  if (tab.kind === 'markdown') {
    tab.unsubscribeRefresh = registerRefreshTarget({
      filePath: tab.filePath,
      kind: 'markdown',
      apply: (payload) => {
        if (typeof payload.content === 'string') {
          renderMarkdownInto(tab, payload.content);
        }
      }
    });
    return;
  }

  // IMAGE tab. The bytes are handed to the viewer through updateImage, which
  // swaps the <img> source only, so the zoom / scroll state survives a refresh.
  //
  // NOTE: the HTML preview (src/htmlPreview.ts) is NOT registered here and
  // never could be - it is a modal <webview> that loads its own file:// URL,
  // not a view-space tab, and RefreshKind has no 'html' member.
  tab.unsubscribeRefresh = registerRefreshTarget({
    filePath: tab.filePath,
    kind: 'image',
    apply: (payload) => {
      if (typeof payload.base64 !== 'string' || typeof payload.mimeType !== 'string') {
        return;
      }
      // Keep the entry current, so toggling this tab into a floating dialog
      // shows the picture as it is on disk NOW instead of the original bytes.
      tab.entry.base64 = payload.base64;
      tab.entry.mimeType = payload.mimeType;
      tab.handle?.updateImage?.(payload.mimeType, payload.base64);
    }
  });
}

/** A viewer disposed itself: drop its tab. */
function handleViewerClosed(tab: ViewTab): void {
  tab.handle = null;
  // A vim toggle disposes this tab's surface in order to mount the other one,
  // and that disposal calls onClose. Removing the tab here would tear down the
  // very tab being rebuilt, so the close that belongs to a remount is ignored:
  // remountTextTab clears the flag and mounts the replacement itself.
  if (tab.remounting) return;
  removeTab(tab);
}

/** Ask a tab's viewer to close; disposal then triggers handleViewerClosed. */
function closeTab(tab: ViewTab): void {
  const handle = tab.handle;
  if (handle) {
    // Null it first: a viewer that closes itself calls onClose, and clearing the
    // reference here keeps that from re-entering this function.
    tab.handle = null;
    handle.close();
    return;
  }
  removeTab(tab);
}

/** Remove a tab from the strip and the panels, disposing its viewer. */
function removeTab(tab: ViewTab): void {
  const index = tabs.indexOf(tab);
  if (index === -1) return;
  tabs.splice(index, 1);

  // Leave the 500 ms refresh thread (src/fileRefresh.ts) BEFORE the viewer is
  // disposed. A MARKDOWN or IMAGE tab owns the registration for its panel, so
  // this is the only place that can cancel it - a text tab's subscription
  // belongs to the surface being closed just below, which cancels its own.
  // Ordering matters: a tick already in flight must not be handed a panel whose
  // element is about to be removed from the document.
  if (tab.unsubscribeRefresh) {
    tab.unsubscribeRefresh();
    tab.unsubscribeRefresh = undefined;
  }

  // A viewer that closed itself has already been disposed and cleared its
  // handle; one that did not is disposed here. Either way, only one close runs.
  const handle = tab.handle;
  tab.handle = null;
  if (handle) handle.close();

  tab.tabEl.remove();
  tab.panelEl.remove();

  if (activeKey === tab.key) {
    const next = tabs[tabs.length - 1];
    if (next) activate(next.key);
    else activeKey = null;
  }
  hideIfEmpty();
}

/**
 * Model that currently OWNS this view space (null until the first switch).
 *
 * The area is model based, exactly like the right-dock 'Files' tab (see
 * setFilesModelName in src/filesTab.ts): every model keeps its own view space,
 * and switching models never reveals the files of the model left behind.
 */
let currentModelName: string | null = null;

/**
 * VIM VIEW per MODEL TAB, in memory only.
 *
 * Unlike the width remembered by `widthPx`, this is never derived from disk
 * and never written to it: the module simply starts with an EMPTY map, so a
 * restart always comes back in plain view/edit mode. Absence means OFF, which
 * is why no entry has to be seeded when a model is first activated.
 *
 * Keyed by model name - the same identity destroyViewSpace() uses - so every
 * model tab keeps its own toggle and switching models restores that model's
 * choice: model A can be in vim mode while model B stays plain. A null key
 * (no model yet) is treated as OFF.
 */
const vimViewByModel = new Map<string, boolean>();

/**
 * Destroy everything this area holds for the model being left behind.
 *
 * Every viewer is closed (so no Monaco model, listener or object URL leaks),
 * the tab and panel elements are removed, the active tab and the remembered
 * width are cleared and the area is collapsed again. The width is cleared on
 * purpose: the incoming model starts from the default share the next time it
 * reveals the area, instead of inheriting the layout of another model.
 */
function destroyViewSpace(): void {
  for (const tab of tabs.slice()) {
    // Cancel this tab's own refresh registration BEFORE its panel goes away.
    // destroyViewSpace runs on a MODEL SWITCH, so the model being left behind
    // must not keep reading its files twice a second in the background.
    if (tab.unsubscribeRefresh) {
      tab.unsubscribeRefresh();
      tab.unsubscribeRefresh = undefined;
    }
    const handle = tab.handle;
    tab.handle = null;
    if (handle) handle.close();
    tab.tabEl.remove();
    tab.panelEl.remove();
  }
  tabs.length = 0;
  activeKey = null;
  widthPx = 0;

  // The command line belongs to the model being LEFT BEHIND: its session runs
  // in that model's working directory, so it is released with the tabs and the
  // incoming model starts on file tabs like every other fresh view space.
  disposeCmdPane();
  viewMode = 'file';
  syncModeUi();

  // The area this thread was serving no longer has any tab of its own, so the
  // 500 ms refresh thread is destroyed with it. The INCOMING model starts it
  // again the next time it reveals the area (see show()).
  setFileRefreshActive(false);

  if (rootEl) {
    rootEl.classList.add('hidden');
    rootEl.style.width = '';
    rootEl.style.flex = '';
  }

  // Nothing is open any more, so the path box must stop describing a file that
  // is gone: leave search mode and fall back to its empty label.
  if (pathBox) pathBox.exitSearch();
  updatePathBox();
}

/**
 * Point this view space at the model in focus (called by renderer.ts on every
 * model switch, right next to setFilesModelName).
 *
 * Switching models DESTROYS the view space of the model being left behind and
 * leaves the incoming model COLLAPSED: its files are not carried over and
 * nothing of the previous model survives. A repeated call for the same model is
 * a no-op, so re-selecting the current tab never throws the open files away.
 */
export function setViewSpaceModelName(modelName: string | null): void {
  if (modelName === currentModelName) return;
  currentModelName = modelName;
  // The toggle is PER MODEL: repaint it from the incoming model's own state, so
  // switching tabs restores that model's choice instead of carrying the previous
  // one over. Absent from the map means plain, so a model that has never been
  // toggled - and every model after a restart - shows the unpressed button.
  syncVimButton();
  // Nothing has been mounted yet: there is no earlier view space to destroy.
  if (!wired) return;
  destroyViewSpace();
}

/**
 * Dispose every tab and hide the area.
 *
 * Called by src/renderer.ts when the ACTIVE MODEL'S WORKING DIRECTORY changes
 * (changeActiveDir / applyTypedDir), on top of whatever internal callers the
 * area already has.
 *
 * WHY A WORKING-DIRECTORY CHANGE CLOSES THE AREA. Everything this view space
 * holds is resolved against the working directory: the tabs were opened from a
 * file tree rooted there, and the searchable path box derives its SEARCH BASE
 * from the active model's working directory (resolveBaseDir in src/pathBox.ts,
 * which turns a remote working directory into an ssh:// base). Neither is
 * re-derived afterwards, so a tab that survived a cd went on searching the OLD
 * tree - which is exactly why a file search stopped working after the working
 * directory changed, and failed outright for a remote directory that was no
 * longer current.
 *
 * Patching each stale reference would only move the problem: the files on
 * screen belong to a tree that is no longer current. Closing the area instead
 * means the next reveal mounts FRESH and resolves the new directory from
 * scratch. Nothing is cached across the teardown.
 *
 * Closing the whole area is ONE deliberate act, so the tabs are disposed
 * directly here instead of walking requestClose and its discard prompt once per
 * dirty buffer. Safe with nothing open: every step is a no-op on an empty area.
 */
export function closeViewSpace(): void {
  // Closing the whole area is ONE deliberate act, so the tabs are disposed
  // directly instead of walking requestClose and its discard prompt once per
  // dirty buffer. Every viewer is closed, so no Monaco model or listener leaks.
  for (const tab of tabs.slice()) {
    // Drop this tab's refresh registration first, for the same reason
    // removeTab does: a MARKDOWN or IMAGE tab owns its own subscription, and a
    // tick must never be handed a panel that is about to leave the document.
    if (tab.unsubscribeRefresh) {
      tab.unsubscribeRefresh();
      tab.unsubscribeRefresh = undefined;
    }
    const handle = tab.handle;
    tab.handle = null;
    if (handle) handle.close();
    tab.tabEl.remove();
    tab.panelEl.remove();
  }
  tabs.length = 0;
  activeKey = null;

  // CLOSING THE AREA ALSO CLOSES THE COMMAND LINE. This is the header's ×
  // button and the working-directory change path: the session runs in the
  // directory that is being left, so its pane and its process go with it and
  // the header returns to file mode for the next reveal.
  disposeCmdPane();
  viewMode = 'file';
  syncModeUi();

  // CLOSING the area destroys the 500 ms refresh thread, exactly as emptying
  // it does. This is the header's × button and the working-directory change
  // path, so the thread must stop here even though hideIfEmpty() would also
  // clear the flag: keeping it explicit makes the teardown readable on its own.
  setFileRefreshActive(false);
  hideIfEmpty();
}

// ---------------------------------------------------------------------------
// One-shot modal action
// ---------------------------------------------------------------------------

/**
 * Open one tab's file in the modal dialog it would have used before this module.
 *
 * A TEXT tab is handed the LIVE editor buffer (tab.handle.getContent()), never
 * the `content` snapshot the entry was mounted with: the file may have been
 * edited since it was opened, and a dialog launched from this header must show
 * what the user is looking at right now, unsaved edits included. Reading the
 * buffer instead of the snapshot is what keeps the toggle from silently rolling
 * the file back to its state at open time.
 *
 * `entry.content` survives only as the fallback for a text tab whose editor is
 * not mounted yet (no handle, e.g. a tab still being built).
 *
 * The dirty state is carried over too, and that is the subtle half: the dialog
 * is seeded with the LIVE buffer, so if it also treated that text as its saved
 * baseline it would consider itself up to date, disable Save and leave the
 * user's unsaved edits with no way to persist them. The editor's own baseline
 * (getSavedContent) is therefore forwarded as `savedContent` whenever the two
 * differ, which is exactly what keeps the dialog dirty - and its Save button
 * clickable - for a tab whose edits are not on disk yet. When the buffer is
 * clean the baseline is identical and nothing is forwarded, so a clean file
 * still opens with Save disabled. A view-only tab renders no Save button at
 * all, so it forwards no baseline either.
 *
 * An IMAGE tab has no text to re-read and its base64 payload never changes, so
 * the viewer is opened from the entry unchanged.
 */
function openModal(tab: ViewTab): void {
  const entry = tab.entry;

  // THE DIALOG INHERITS THE TOGGLE. A model showing its files in vim view
  // expects the floating dialog to behave the same way, so the surface is
  // chosen from the model's state rather than hard-wired to Monaco. Both
  // openers take the same options object (the vim pane mirrors the editor's
  // contract), which is why one variable can stand for either.
  const openDialog = (isVimViewEnabled(currentModelName)
    ? openVimTextPane
    : openFileEditor) as (
    opts: Parameters<typeof openFileEditor>[0]
  ) => { close: () => void };

  // A MARKDOWN tab has no editable buffer (its panel holds rendered HTML), so
  // the dialog shows the .md SOURCE read-only - the same bytes the caller
  // supplied. Without this branch the entry would fall through to the image
  // viewer below and open a blank picture, because a markdown entry carries
  // neither base64 nor a MIME type.
  if (entry.kind === 'markdown') {
    openDialog({
      fileName: entry.fileName,
      filePath: entry.filePath,
      content: entry.content ?? '',
      readOnly: true
    });
    return;
  }

  if (entry.kind === 'text') {
    const live = tab.handle?.getContent?.();
    const liveText = typeof live === 'string' ? live : null;
    // Only the LIVE buffer can be dirty: the entry's snapshot is a plain string
    // with no baseline to compare against, so the fallback path leaves the
    // dialog on its default (clean) baseline.
    // The baseline can come from two places now: the live surface's own getter
    // (Monaco and the vim pane both expose it), or the value this tab carried
    // across a vim toggle when the surface is mid-swap. Without the fallback a
    // dialog opened right after a toggle could mistake edited bytes for saved.
    const baseline = liveText !== null && !tab.readOnly
      ? (tab.handle?.getSavedContent?.() ?? tab.savedContent)
      : undefined;
    openDialog({
      fileName: entry.fileName,
      filePath: entry.filePath,
      content: liveText !== null ? liveText : entry.content ?? '',
      // Forward the baseline ONLY when it is older than the buffer: an equal
      // value would just restate `content`, and an undefined getter (an editor
      // that has none) falls back to the clean default.
      savedContent:
        typeof baseline === 'string' && baseline !== liveText ? baseline : undefined,
      readOnly: tab.readOnly,
      save: tab.readOnly ? undefined : entry.save,
      // The round trip: this tab and the dialog hold INDEPENDENT Monaco buffers
      // over one file, so a save in the dialog would otherwise leave the tab
      // marked dirty (and asking to discard edits that are already on disk).
      // The dialog reports its successful saves here and the tab's editor
      // adopts them. Optional accessors guard the case where the tab was
      // closed while the dialog stayed open.
      onSaved: (saved) => {
        tab.handle?.markSaved?.(saved);
      }
    });
    return;
  }
  openImageViewer({
    fileName: entry.fileName,
    filePath: entry.filePath,
    mimeType: entry.mimeType ?? 'image/png',
    base64: entry.base64 ?? ''
  });
}

/**
 * Header action: re-open the ACTIVE file in a floating modal dialog.
 *
 * ONE-SHOT, not a mode. The tab stays in place, this area keeps hosting every
 * later View/Edit request, and no state is recorded - so the button looks the
 * same after a click as before it, and clicking it again simply opens another
 * dialog. There is nothing to switch back from, because nothing was switched.
 *
 * The dialog it opens is seeded from the tab's live buffer (see openModal), so
 * the toggle follows the file the user has been editing rather than the copy
 * that existed when the tab was opened.
 */
function openActiveInModal(): void {
  const active = tabs.find((t) => t.key === activeKey);
  if (active) openModal(active);
}

// ---------------------------------------------------------------------------
// File path box
// ---------------------------------------------------------------------------

/** The tab currently shown, or undefined when the area is empty. */
function activeTab(): ViewTab | undefined {
  return tabs.find((t) => t.key === activeKey);
}

/** Full path of the active file, or '' when no tab is open. */
function activeFilePath(): string {
  const tab = activeTab();
  return tab ? tab.filePath : '';
}

/**
 * Write the active file's path into the box.
 *
 * READ-ONLY state: this is the plain text of the current file. While the box is
 * a SEARCH FIELD the text stays out of sight (the input covers it), but it is
 * still updated so leaving search mode shows the right path immediately.
 */
function updatePathBox(): void {
  if (!pathBox) return;
  // The box decides how the path is drawn (read-only line, ellipsised) and
  // leaves search mode by itself when the path actually changes, because a
  // different file means a different neighbourhood to query.
  pathBox.setPath(activeFilePath());
}

/**
 * Open a match picked in a path box, in the view space.
 *
 * The file is read through the channels that already guard reads (readFileRaw
 * for text, readImageFile for images) and then mounted exactly the way the
 * 'Files' tab mounts a file, so a match behaves like any other View request: a
 * text file opens in a VIEW-ONLY tab, an image in an image tab, and the modal
 * dialogs remain the fallback if this area declines the request.
 *
 * This is the ONE opener for every path box in the application: it is handed to
 * setPathBoxOpenHandler at module scope, so a match picked in the code editor's
 * or the image preview's path line lands here too. Keeping it in this module is
 * what lets a match open the way this area opens files, without src/pathBox.ts
 * ever importing a host that imports it back.
 */
async function openSearchResult(filePath: string): Promise<void> {
  const bridge = getBridge();
  if (!bridge) return;

  // Already open: just bring that tab to the front.
  const existing = tabs.find((t) => t.filePath === filePath);
  if (existing) {
    show();
    activate(existing.key);
    return;
  }

  const fileName = baseNameOf(filePath);

  // Which viewer may this match use? Only MAIN can answer that reliably: it
  // runs the byte-sniffing classifier in src/common/common.ts, which recognises
  // a text file whose extension is UNLISTED or ABSENT (Makefile, .gitignore,
  // README, ...). This module must not import that file (it pulls in fs and
  // ssh2), so the extension tables mirrored above can only act as a FALLBACK.
  //
  // A refusal is decisive and opens NOTHING. That is the pre-existing behaviour
  // for every match the mirror could not name, and it is exactly what keeps a
  // binary picked out of a search - a .zip, an .exe, a stray object file - from
  // being dragged into a read-only Monaco tab as mojibake.
  let verdict: { viewable: boolean; kind?: 'image' | 'text' | ''; } | null = null;
  if (typeof bridge.canViewFile === 'function') {
    try {
      verdict = await bridge.canViewFile(filePath);
    } catch (e) {
      // A FAILED verdict is not a refusal: fall through to the mirrored tables.
      console.error('[viewSpace] Failed to classify the search result', filePath, e);
      verdict = null;
    }
  }
  if (verdict && !verdict.viewable) return;

  // What survives is a file SOME viewer can draw. The text route takes
  // everything that is not a RASTER image - and never .svg, whose source is XML
  // text and must stay openable here even though main reports it as 'image'
  // because its BYTES are also a picture. When no verdict came back (an older
  // bridge), the mirrored tables decide exactly as they did before.
  const raster = isRasterImagePath(filePath);
  const textRoute = verdict ? !raster : isTextFilePath(filePath);

  // TEXT first: a file that is both (an SVG) opens as XML text, matching the
  // text route the 'Files' tab takes for an Edit request.
  if (textRoute && typeof bridge.readFileRaw === 'function') {
    try {
      const read = await bridge.readFileRaw(filePath);
      if (!read || !read.ok || typeof read.content !== 'string') {
        window.alert((read && read.error) || 'Unable to read this file.');
        return;
      }
      if (
        openInViewSpace({
          filePath,
          fileName,
          kind: 'text',
          content: read.content,
          readOnly: true
        })
      ) {
        return;
      }
      openFileEditor({
        fileName,
        filePath,
        content: read.content,
        readOnly: true
      });
    } catch (e) {
      console.error('[viewSpace] Failed to open the search result', filePath, e);
      window.alert(e instanceof Error ? e.message : String(e));
    }
    return;
  }

  if (isImageFilePath(filePath) && typeof bridge.readImageFile === 'function') {
    try {
      const result = await bridge.readImageFile(filePath);
      if (
        !result ||
        !result.ok ||
        typeof result.base64 !== 'string' ||
        typeof result.mimeType !== 'string'
      ) {
        window.alert((result && result.error) || 'Unable to read this image.');
        return;
      }
      if (
        openInViewSpace({
          filePath,
          fileName,
          kind: 'image',
          mimeType: result.mimeType,
          base64: result.base64
        })
      ) {
        return;
      }
      openImageViewer({
        fileName,
        filePath,
        mimeType: result.mimeType,
        base64: result.base64
      });
    } catch (e) {
      console.error('[viewSpace] Failed to open the search result', filePath, e);
      window.alert(e instanceof Error ? e.message : String(e));
    }
  }
}

/**
 * Show a file in the view space, revealing the area if it is still hidden.
 *
 * Returns TRUE when the request was handled here and FALSE when it was not, so
 * the caller can fall back to its previous behaviour. A request is refused when
 * the area is not present in the document (an older index.html), or when this
 * area cannot render the REQUESTED kind for that path - the test is per kind, so
 * a file that is both (an SVG: XML source and picture bytes) is accepted for
 * whichever kind the caller asked for.
 *
 * A file already open in the same mode is brought to the front instead of
 * mounting a second editor on the same buffer.
 */
export function openInViewSpace(entry: ViewSpaceEntry): boolean {
  if (!ensureDom()) return false;
  if (!entry || !entry.filePath) return false;

  // Hold this module to its promise: text and images only. The check is per
  // REQUESTED kind, not on the single preferred label, because one file can be
  // both: an SVG previews as a picture and edits as XML text. Comparing the
  // preferred label instead would refuse the preview the main process just
  // served, which is how SVG files used to fall back to the modal dialog.
  if (entry.kind === 'image') {
    if (!isImageFilePath(entry.filePath)) return false;
  } else if (entry.kind === 'markdown') {
    // A rendered markdown tab: the caller supplies the .md SOURCE in `content`
    // and this area turns it into formatted HTML. Only .md/.markdown qualify,
    // so a stray request for another extension is refused (and the caller
    // falls back to its own viewer).
    if (!isMarkdownFilePath(entry.filePath)) return false;
  } else if (entry.kind === 'text') {
    // An EXPLICIT text request is honoured for any path this area cannot claim
    // as a RASTER picture, whatever the extension happens to look like. The
    // caller has already proven the bytes are text: the 'Files' tab obtains the
    // main-process canEditFile / canViewFile verdict, which is built on
    // isTextFile() in src/common/common.ts - whose unknown-extension branch
    // SNIFFS the leading bytes - and then hands over content read with
    // readFileRaw. The renderer cannot run that sniff (common.ts imports fs and
    // ssh2), so this module mirrors the extension tables by hand and
    // isTextFilePath() below is blind to an unlisted or absent extension.
    // Consulting it here is exactly what made a perfectly readable Makefile /
    // .gitignore / README fall through to the modal dialog, so it is NOT a
    // precondition for an explicit text tab. Only a raster image is refused:
    // those bytes can never be shown as characters, so the caller keeps its own
    // fallback viewer for them.
    if (isRasterImagePath(entry.filePath)) return false;
  } else {
    return false;
  }

  const readOnly = entry.kind === 'text' ? entry.readOnly === true : false;
  const key = entry.kind + '|' + (readOnly ? 'v' : 'e') + '|' + entry.filePath;

  const existing = tabs.find((t) => t.key === key);
  if (existing) {
    show();
    activate(existing.key);
    return true;
  }

  const tab = createTabShell(entry, readOnly);
  tabs.push(tab);
  if (tabsEl) tabsEl.appendChild(tab.tabEl);
  if (panelsEl) panelsEl.appendChild(tab.panelEl);

  // Reveal the area and the panel BEFORE mounting: both embedded viewers
  // measure their host on construction, and a display:none panel would hand
  // them a zero-sized box.
  show();
  activate(tab.key);
  mountViewer(tab);

  return true;
}

/** True when at least one file is currently shown in the area. */
export function isViewSpaceOpen(): boolean {
  return tabs.length > 0;
}


// ---------------------------------------------------------------------------
// App-wide "open this match" action for the shared path box
// ---------------------------------------------------------------------------
// The SAME searchable box (src/pathBox.ts) is mounted by this area, by the code
// editor's path line and by the image preview's path line, so a match can be
// picked from any of the three. Exactly one opener serves all of them, and it is
// the one that already knows how this application shows a file:
// openSearchResult reads the bytes through the guarded channels and mounts them
// here, falling back to the modal dialogs when this area declines.
//
// Registered at module scope because it is a single application-wide hook, not
// per-instance state; openSearchResult is a hoisted function declaration, so the
// call can sit above its definition. Injecting it (rather than importing this
// module from pathBox.ts) keeps the dependency graph acyclic:
//
//     viewSpace -> fileEditor  -> pathBox
//     viewSpace -> imageViewer -> pathBox
//
// so pathBox never imports a host that imports it back.
setPathBoxOpenHandler(openSearchResult);

// The SEARCH BASE of every path box in this area is derived from the ACTIVE
// MODEL's working directory (resolveBaseDir in src/pathBox.ts). The provider
// below is not called once - resolveBaseDir evaluates it on EVERY search and
// forwards the result to getWorkingDirInfo, so a model switch or a cd inside
// the current model is picked up by the very next keystroke.
//
// It used to pass no model name at all, and the main process answers a
// nameless question with process.cwd() (axle:getWorkingDirInfo in
// src/main.ts): the box then walked the application's own start directory
// instead of the model's tree, which is why a search seemed stuck in the
// first working directory no matter what the user had opened since.
//
// Reading `currentModelName` here rather than capturing it at mount time is
// what keeps the answer live: setViewSpaceModelName reassigns that module
// state on every model switch.
setPathBoxModelNameProvider(() => currentModelName);
