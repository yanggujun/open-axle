/**
 * vimTextPane.ts - the VimView-driven text surface of the view space.
 *
 * The view space normally mounts Monaco for text files (src/fileEditor.ts).
 * When a model tab has VIM VIEW switched on, the SAME tab - and the floating
 * dialog that tab toggles into - mounts this pane instead, so the viewer and the
 * editor become modal editors driven by the standalone engine in src/vimView.ts
 * (see .axle/vimview.md for what that engine implements).
 *
 * The pane deliberately mirrors the contract of openFileEditor:
 *   - the same options (content / savedContent / save / readOnly / embedded /
 *     parent / onClose / onDirtyChange / onSaved), so the view space can pick
 *     either surface without knowing which one it got;
 *   - the same handle (close / isDirty / getContent / getSavedContent /
 *     markSaved), so the header's "open in a modal dialog" action and the save
 *     round trip between a tab and its dialog keep working untouched.
 *
 * Everything the engine needs is public API: keys go in through feedKeys(),
 * lines and the cursor come out of getLines() / getCursor() / getMode(), the
 * pending count/operator goes on the status line through getStatusLine(), the
 * ':' prompt through getCmdline() / getCmdlineType(), and the Ex quit commands
 * (:q :wq :x) arrive as isQuitRequested(), cleared with clearQuit().
 *
 * CLIPBOARD: Ctrl/Cmd+C, X and V bridge the OPERATING SYSTEM clipboard, so text
 * moves between this pane and any other application - or another tab of this
 * app. C and X run the engine's own yank/delete (`y` / `yy` / `d` / `dd`) and
 * then copy the UNNAMED register, which keeps the vim registers and the OS
 * clipboard in step instead of maintaining two ideas of "what was copied". V
 * hands the key to the browser and inserts the text on the resulting paste
 * event. Because that unnamed register is shared by every VimView in the
 * process (see sharedUnnamed in src/vimView.ts), a yank in one vim pane can be
 * pasted with `p` in another; the numbered and named registers stay per pane,
 * since they track that buffer's own edit history.
 *
 * MOUSE: the wheel and the scrollbar scroll the buffer, and a CLICK puts the
 * cursor where the pointer is - in every mode, without changing the mode (a
 * click is a positioning gesture, not a mode switch). The wheel needed a fix
 * rather than a feature: renderLines() is the repaint for everything including
 * the scroller's own scroll event, and the 'keep the cursor on screen' step it
 * performs used to run on every paint, so each wheel notch was immediately
 * undone. That step is now gated on the cursor LINE changing, which is the only
 * signal that the CURSOR (rather than the mouse) asked for the move. A click is
 * translated from pixels to a buffer position with a canvas-measured character
 * width, because the pane's font stack resolves differently per machine and a
 * hard-coded advance would put the cursor one column off on some of them.
 *
 * Nothing here is persisted: vim view is an in-memory, per-model-tab state
 * owned by src/viewSpace.ts, so a restart always comes back in plain mode.
 */

// Presentation for this pane and the header toggle: the .vim-pane* surface,
// the drawn cursor, the status/command lines and .view-space-vim. Imported
// here (not from the global stylesheets) so the vim feature - engine, pane and
// styles - stays one unit, the same arrangement src/attachment.ts and
// src/diffView.ts use. global.d.ts declares '*.css', so this type-checks.
import './vimTextPane.css';

import VimView from './vimView';
import type { Cursor, SearchMatch, VimMode } from './vimView';
// The dialog BOX - overlay, header, title, dirty dot, close button and the
// shared searchable path line - comes from src/surfaceCommon.ts, the same
// builder the Monaco editor uses. That is what keeps the two surfaces
// pixel-identical, and the path line in particular is the SAME control the
// view-space header and the image preview mount, including its in-box
// magnifier that turns the line into a file-search field.
import { buildDialogChrome, createSaveController } from './surfaceCommon';
import type { SaveController } from './surfaceCommon';
// Language highlighting for this surface. src/vimHighlight.ts owns EVERY monaco
// import, so src/vimView.ts stays a pure buffer engine and this pane keeps
// working - in plain text - when Monaco or the file's language is unavailable.
import { guessLanguageId, isHighlightAvailable, tokenizeLines } from './vimHighlight';
import type { HighlightToken } from './vimHighlight';
// Maximize / restore artwork for the dialog header. Every SVG icon in the app
// lives in src/icons.ts, and these are the PATH arrays rather than finished
// markup: src/fileEditor.ts builds its own <svg> from the same two constants,
// so the vim dialog draws the identical mark instead of a lookalike.
import { MAXIMIZE_PATHS, RESTORE_PATHS } from './icons';
// The 500 ms refresh thread (src/fileRefresh.ts). This pane registers ITSELF,
// exactly like the Monaco editor it replaces, so a tab - and the floating
// dialog that tab toggles into - picks up a file changed on disk without the
// view space having to wire anything per surface.
import { registerRefreshTarget } from './fileRefresh';

// The vim logo artwork now lives with every other SVG icon in src/icons.ts;
// it is re-exported here so existing importers of this module keep working.
import { VIM_LOGO_SVG } from './icons';
export { VIM_LOGO_SVG };

/** What a save callback must resolve with (mirrors FileEditorSaveResult). */
export interface VimTextPaneSaveResult {
  ok: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Vim logo
// ---------------------------------------------------------------------------

/**
 * Build the vim logo element.
 *
 * innerHTML on a DETACHED holder is the shortest correct way to turn the
 * trusted markup above into a real <svg> in the SVG namespace (createElement
 * would need one call per node). The holder never enters the document: only its
 * single child is returned. Returns null if the markup somehow failed to parse,
 * so callers can stay defensive.
 */
export function buildVimLogoSvg(): SVGSVGElement | null {
  const holder = document.createElement('span');
  holder.innerHTML = VIM_LOGO_SVG;
  const svg = holder.firstElementChild;
  return svg instanceof SVGSVGElement ? svg : null;
}

/** Options accepted by openVimTextPane. */
export interface VimTextPaneOptions {
  /** Display name shown in the dialog header and on the status line. */
  fileName: string;
  /** Full path of the file; used as the tooltip. */
  filePath: string;
  /** Initial buffer. */
  content: string;
  /**
   * The text `content` was last PERSISTED as, when the incoming buffer already
   * carries unsaved edits. Omitted - the usual case - the baseline IS
   * `content`, so the pane opens clean. The view space forwards it when it
   * re-hosts a live buffer (a mode switch or the floating dialog).
   */
  savedContent?: string;
  /** Persist the buffer. Omitted for a view-only pane (no Save path at all). */
  save?: (content: string) => Promise<VimTextPaneSaveResult>;
  /** Refuse every editing command; motions, searches and yanking still work. */
  readOnly?: boolean;
  /** Mount into a tab panel without the modal chrome (backdrop / header). */
  embedded?: boolean;
  /** Mount point; defaults to document.body. */
  parent?: HTMLElement;
  /** Called once after the pane disposed itself and left the DOM. */
  onClose?: () => void;
  /** Called whenever the buffer becomes dirty or clean (on a change only). */
  onDirtyChange?: (dirty: boolean) => void;
  /** Called after a save succeeded, with the text just persisted. */
  onSaved?: (content: string) => void;
}

/** Live handle; a structural superset of FileEditorHandle. */
export interface VimTextPaneHandle {
  /** The mounted element (overlay for a dialog, block for an embedded pane). */
  el: HTMLElement;
  /** Dispose the pane; asks first while the buffer is dirty. */
  close: () => void;
  /** True while the buffer differs from the last saved text. */
  isDirty: () => boolean;
  /** The LIVE buffer (not the string this pane was opened with). */
  getContent: () => string;
  /** The text the live buffer was last persisted as - its dirty baseline. */
  getSavedContent: () => string;
  /** Adopt a text another surface persisted for the same file. */
  markSaved: (content: string) => void;
  /**
   * Adopt bytes that were just read BACK FROM DISK for this same file.
   *
   * The receiving end of the 500 ms refresh thread (src/fileRefresh.ts), and
   * the vim counterpart of FileEditorHandle.reloadFromDisk.
   *
   * Unlike markSaved - which adopts a save made by another surface and is
   * therefore allowed to override what the user has typed - this call refuses
   * to touch a DIRTY buffer: the bytes on disk are not a newer version of the
   * user's work, and overwriting them would silently destroy edits.
   *
   * The incoming text is compared in its NORMALISED (LF) form, because the
   * engine's buffer is always LF internally while the file may be CRLF;
   * comparing the raw strings would report a change on every single tick for
   * any Windows-line-ended file.
   *
   * Does nothing once the pane has been disposed.
   */
  reloadFromDisk: (content: string) => void;
  /** Focus the buffer so keystrokes reach the engine. */
  focus: () => void;
}

/** One visual-mode selection, already normalised (a is before b). */
interface VimSelection {
  a: Cursor;
  b: Cursor;
  linewise: boolean;
}

/** Fixed row height in CSS pixels; every row is positioned by this value. */
const LINE_HEIGHT = 19;
/** Rows drawn above and below the viewport so scrolling does not flash. */
const OVERSCAN = 40;
/**
 * Left padding inside the buffer, in pixels (mirrors .vim-pane-line).
 *
 * This is the gap between the line numbers and the text, and it is ONE of three
 * places that must all carry the same number:
 *
 *   - .vim-pane-line's left padding in src/vimTextPane.css
 *   - lineDecorationsWidth in the Monaco options (src/fileEditor.ts), so
 *     toggling VIM VIEW does not shift the text sideways
 *   - here, because the caret is positioned with PAD_X too - a smaller value
 *     draws it left of the character it is supposed to sit on
 *
 * The gutter's box-shadow mask in the stylesheet repeats the same width, which
 * is what keeps the gap while the buffer is panned horizontally.
 */
const PAD_X = 12;

/** Status-line label per engine mode. */
const MODE_LABEL: Record<VimMode, string> = {
  normal: 'NORMAL',
  insert: 'INSERT',
  replace: 'REPLACE',
  visual: 'VISUAL',
  'visual-line': 'V-LINE',
  cmdline: 'COMMAND'
};

/**
 * Keys a VIEW-ONLY pane forwards in normal/visual mode.
 *
 * The engine has no read-only flag of its own, so the pane filters instead:
 * only motions, searches, visual mode, yanking and the Ex prompt get through.
 * Every command that could change the buffer (i a o R x d c p r ~ ...) is
 * refused, so a file opened for READING can never be modified by a keystroke.
 */
const READ_ONLY_KEYS = new Set<string>([
  'h', 'j', 'k', 'l', 'w', 'W', 'b', 'B', 'e', 'E', 'g', 'G', '0', '^', '$',
  '{', '}', '(', ')', '%', ';', ',', 'f', 'F', 't', 'T', 'n', 'N', 'v', 'V',
  'y', 'o', '_', '+', '-', '|', ' ',
  '\r', '\n', '\x06', '\x02', '\x04', '\x15', '\x05', '\x19', '\x1b',
  '1', '2', '3', '4', '5', '6', '7', '8', '9', '/', '?', ':'
]);

/**
 * Ex commands a VIEW-ONLY pane may submit.
 *
 * Navigation (:n, :$), search (:noh), quitting (:q) - and the :set family,
 * which is included because options are NOT buffer content: a reader can run
 * `:set nonumber` (or `:set number`) to hide or show the line-number gutter on
 * a file they are only reading. Every command that could write to the file
 * stays refused.
 */
const READ_ONLY_EX = /^(q|q!|qa|qa!|noh|nohlsearch|\d+|\$|se|set|setlocal|sets?\s.*|setlocal\s.*)$/;

/** Normalise CRLF / CR so the engine and the baseline agree byte for byte. */
const normalize = (text: string): string => text.replace(/\r\n?/g, '\n');

/**
 * Cells one TAB advances; must stay equal to `.vim-pane-line`'s `tab-size` in
 * src/vimTextPane.css (4).
 *
 * The engine counts a tab as ONE column because it is one character in the
 * buffer, but the browser paints it as a jump to the next tab stop. Caret
 * arithmetic that multiplies a buffer column by the character width therefore
 * drifts LEFT of the text by (tab width - 1) cells for every tab before the
 * cursor - the 'cursor is in the wrong place while typing' symptom on a
 * tab-indented line, worse the deeper the line is indented.
 */
const TAB_CELLS = 4;

/**
 * True for characters the terminal world calls DOUBLE WIDTH (CJK, Hangul,
 * fullwidth forms, most emoji).
 *
 * One buffer column, two cells - so the same column-times-width arithmetic
 * lands the caret one cell short for every one of them before the cursor. The
 * ranges below are the Unicode East Asian Wide / Fullwidth blocks that matter in
 * practice; anything unlisted is treated as ONE cell, which is the safe default
 * (a caret one cell off beats a caret two off).
 */
function isWideChar(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||   // Hangul Jamo
    (code >= 0x2e80 && code <= 0x303e) ||   // CJK radicals, Kangxi, punctuation
    (code >= 0x3041 && code <= 0x33ff) ||   // Hiragana, Katakana, CJK symbols
    (code >= 0x3400 && code <= 0x4dbf) ||   // CJK Extension A
    (code >= 0x4e00 && code <= 0x9fff) ||   // CJK Unified Ideographs
    (code >= 0xa000 && code <= 0xa4cf) ||   // Yi
    (code >= 0xac00 && code <= 0xd7a3) ||   // Hangul Syllables
    (code >= 0xf900 && code <= 0xfaff) ||   // CJK Compatibility Ideographs
    (code >= 0xfe30 && code <= 0xfe6f) ||   // CJK Compatibility Forms
    (code >= 0xff00 && code <= 0xff60) ||   // Fullwidth Forms
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) || // Emoji (pictographs)
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)    // CJK Extensions B+
  );
}

/**
 * How many CELLS of `text` sit before buffer column `col`.
 *
 * This is the caret's horizontal offset in `ch` units, so it can go straight
 * into a calc(): one cell of the buffer font per unit. It is NOT simply `col`,
 * because a buffer column and a screen cell only coincide while every preceding
 * character is single width and none of them is a tab - see TAB_CELLS and
 * isWideChar above. `col` is clamped to the line length, which is also how
 * insert mode uses it (the insertion index may be one past the last character).
 *
 * Surrogate pairs are stepped over as ONE character, so an emoji counts once
 * rather than twice.
 */
function caretCells(text: string, col: number): number {
  const limit = Math.min(col, text.length);
  let cells = 0;
  for (let i = 0; i < limit; i++) {
    const code = text.charCodeAt(i);
    if (code === 9) {
      // Advance to the next tab stop, the way `tab-size` does.
      cells += TAB_CELLS - (cells % TAB_CELLS);
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < limit) {
      // High surrogate: the pair occupies one cell, or two for a wide emoji.
      const full = text.codePointAt(i) ?? code;
      cells += isWideChar(full) ? 2 : 1;
      i++;
      continue;
    }
    cells += isWideChar(code) ? 2 : 1;
  }
  return cells;
}

/**
 * Put text on the OPERATING SYSTEM clipboard.
 *
 * The same two-step idiom src/logView.ts uses for its copy action, reused rather
 * than reinvented so every copy in this window behaves alike: the async
 * Clipboard API when the renderer exposes it, and an off-screen textarea with
 * document.execCommand('copy') for a context where that API is missing or
 * refuses the write.
 *
 * Electron's `clipboard` module is NOT an option here: it lives in the MAIN
 * process and is bridged to this renderer only for FILE lists
 * (axle.setClipboardFiles), not for text. Going through the DOM keeps Ctrl+C
 * synchronous, which matters inside a keydown handler.
 */
function writeClipboard(text: string): void {
  const nav = navigator as Navigator & { clipboard?: { writeText(t: string): Promise<void> } };
  if (nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    // Fire and forget: the key handler must return immediately, and a rejected
    // write (a document without focus, a permission prompt that was dismissed)
    // falls back instead of surfacing an unhandled rejection.
    nav.clipboard.writeText(text).catch(() => copyViaExecCommand(text));
    return;
  }
  copyViaExecCommand(text);
}

/** The pre-Clipboard-API copy path: a temporary off-screen textarea. */
function copyViaExecCommand(text: string): void {
  try {
    const holder = document.createElement('textarea');
    holder.value = text;
    // Off-screen rather than display:none - execCommand('copy') copies the
    // SELECTION, and a display:none element cannot be selected.
    holder.setAttribute('readonly', 'true');
    holder.style.position = 'fixed';
    holder.style.top = '-1000px';
    holder.style.opacity = '0';
    document.body.appendChild(holder);
    holder.select();
    document.execCommand('copy');
    document.body.removeChild(holder);
  } catch {
    // Nothing further to try. The status line still reports what was attempted.
  }
}

/**
 * Translate a DOM keyboard event into the key string the engine consumes.
 *
 * Returns null for anything the browser should keep handling (plain Alt
 * chords, F-keys, IME composition). Named keys become the engine's <Esc> /
 * <CR> / <Left> tokens, and Ctrl+letter becomes the matching control character
 * the engine expects (Ctrl-r = 0x12, Ctrl-f = 0x06, ...).
 */
function keyToVimKey(ev: KeyboardEvent, mode: VimMode): string | null {
  if (ev.altKey) return null;
  if (ev.ctrlKey || ev.metaKey) {
    // Ctrl-[ is Escape, exactly as in Vim.
    if (ev.key === '[') return '\x1b';
    const lower = ev.key.toLowerCase();
    if (lower.length === 1 && lower >= 'a' && lower <= 'z') {
      // Ctrl-C abandons insert mode; no other Ctrl chord is intercepted.
      if ((mode === 'insert' || mode === 'replace') && lower === 'c') return '\x1b';
      return String.fromCharCode(lower.charCodeAt(0) - 96);
    }
    return null;
  }
  switch (ev.key) {
    case 'Escape': return '\x1b';
    case 'Enter': return '\r';
    case 'Tab': return '\t';
    case 'Backspace': return '\x08';
    case 'Delete': return '\x7f';
    case 'ArrowLeft': return '<Left>';
    case 'ArrowRight': return '<Right>';
    case 'ArrowUp': return '<Up>';
    case 'ArrowDown': return '<Down>';
    case 'Home': return '<Home>';
    case 'End': return '<End>';
    case 'PageDown': return '<C-f>';
    case 'PageUp': return '<C-b>';
    default: break;
  }
  if (ev.key.length === 1) return ev.key;
  return null;
}

/**
 * Mount a VimView-driven text pane and return its handle.
 *
 * The vim counterpart of openFileEditor: same options, same handle, same
 * save/dirty round trip - only the editing surface differs (a rendered buffer
 * instead of a Monaco model).
 */
export function openVimTextPane(options: VimTextPaneOptions): VimTextPaneHandle {
  const parent = options.parent ?? document.body;
  const embedded = options.embedded === true;
  const readOnly = options.readOnly === true;

  // THE FILE'S OWN LINE ENDING, remembered so a save writes it back.
  //
  // The engine's buffer is always LF internally - src/vimView.ts splits and
  // joins on '\n' - so what is handed to the engine below is normalised. The
  // PLAIN editor (src/fileEditor.ts) preserves whatever endings the file
  // already had, and without this the vim pane disagreed with it: opening a
  // CRLF file and changing ONE character rewrote every line ending in the
  // file. The separator is therefore detected from the incoming text and
  // re-applied when the buffer leaves this pane (save or getContent).
  const eol = (options.content ?? '').indexOf('\r\n') >= 0 ? '\r\n' : '\n';

  const initial = normalize(options.content ?? '');
  const initialBaseline = options.savedContent != null
    ? normalize(options.savedContent)
    : initial;

  // The engine. It loads the user's own vimrc when one exists, so mappings and
  // options behave the same here as in Neovim.
  const view = new VimView({ initialText: initial });

  // LINE NUMBERS ON BY DEFAULT, matching the plain editor this pane replaces.
  // This is the engine's OWN 'number' option, so it is not a private flag that
  // drifts from the rest of the surface: `:set nonumber` and `:set number`
  // toggle it at runtime, and a host vimrc that sets (or clears) it wins,
  // exactly as it would in Vim.
  view.setOption('number', true);

  // LANGUAGE HIGHLIGHTING. The language is derived from the file name and is
  // passed EXPLICITLY to tokenizeLines() below - never kept as a module-wide
  // language - so two panes showing different files are coloured independently.
  // An unknown extension, or a build without Monaco, leaves languageId empty
  // and highlightOn false; the pane then paints exactly what it painted before
  // highlighting existed, so the feature is purely additive.
  const languageId = guessLanguageId(options.filePath || options.fileName);
  const highlightOn = languageId.length > 0 && isHighlightAvailable();

  let disposed = false;
  /**
   * Teardown thunk of this pane's registration with the 500 ms refresh thread
   * (src/fileRefresh.ts), or null while it is not registered.
   *
   * Kept per instance so dispose() can cancel exactly this pane's subscription:
   * a toggled-away tab must not keep receiving disk reads twice a second and
   * try to write them into an abandoned engine.
   */
  let unsubscribeRefresh: (() => void) | null = null;
  // Maximize / restore state for the FLOATING dialog's header toggle. The vim
  // pane used to insert only a flexible spacer here, so toggling a view-space
  // tab into the modal dialog in vim mode silently lost the maximize control
  // the Monaco dialog offers. `maxBtn` is null for an embedded pane, which
  // mounts no header at all, and the flag only ever matters while it exists.
  let maximized = false;
  let maxBtn: HTMLButtonElement | null = null;
  // ---- Drag-to-move state (see onHeaderMouseDown / onMoveMove) ----
  //
  // Last top-left and size the user dragged the dialog to, in VIEWPORT px,
  // plus a "has a position" flag so an untouched dialog keeps its flex-CENTRED
  // default instead of snapping to 0/0. moveOffset is the pointer's offset
  // inside the bar; headerDragMoved marks a drag that actually displaced the
  // dialog so its trailing double-click does not also toggle maximize.
  //
  // The vim dialog is the SAME window as the Monaco one (both build their box
  // with src/surfaceCommon.ts and share the .file-editor root class), so it has
  // to be movable too: it used to offer only maximize and close, and a user who
  // toggled a tab into this dialog could not shift it off whatever it covered.
  let userLeft = 0;
  let userTop = 0;
  let userWidth = 0;
  let userHeight = 0;
  let hasUserPos = false;
  let moveOffsetX = 0;
  let moveOffsetY = 0;
  let headerDragMoved = false;
  // The dialog's size, measured ONCE when the gesture starts and reused for its
  // whole duration.
  //
  // It must NOT be re-read from dialog.offsetWidth/offsetHeight on every
  // mousemove: offsetWidth is an OUTER size (content + padding + border) while
  // an inline width/height sets the CONTENT box, so every read-then-write cycle
  // adds the frame again and the dialog visibly GROWS while it is dragged - the
  // bug src/fileEditor.ts and src/htmlPreview.ts each had to fix.
  let moveWidth = 0;
  let moveHeight = 0;
  // Set once the current gesture has pinned the box to an explicit fixed
  // position and size, so those inline styles are written exactly one time
  // instead of on every frame.
  let movePinned = false;
  let statusMsg = '';
  // The dirty flag, the baseline, the in-flight save state and the discard
  // prompt all live in the shared createSaveController (src/surfaceCommon.ts),
  // the same machine the Monaco dialog runs. `saves` is assigned AFTER setStatus
  // and setBusy exist below: the controller calls those seams from its own
  // constructor, so building it any earlier would hit the temporal dead zone.
  // Every use below therefore guards on it being non-null.
  let saves: SaveController | null = null;
  /** Visual-mode anchor: the cursor when the selection started. */
  let visualAnchor: Cursor | null = null;
  /**
   * Cursor LINE at the last paint, so "scroll to keep the cursor visible" only
   * runs when the cursor actually moved.
   *
   * renderLines() is the repaint for EVERYTHING - a keystroke, a resize, and the
   * scroller's own scroll event. Re-applying the scroll-to-cursor arithmetic on
   * that last one fought the user: each wheel notch scrolled the view, fired the
   * event, repainted, and was immediately snapped back to the cursor line, so
   * the mouse wheel appeared to do nothing in any file long enough to overflow.
   * The cursor line CHANGING is the signal that the cursor asked for the move;
   * if it did not, whoever scrolled - the wheel, a scrollbar drag, or a ':set
   * lines' re-measure - is allowed to keep the position.
   *
   * -1 forces the first paint to position the view.
   */
  let lastPaintedCursorLine = -1;
  // The COLUMN is tracked too: `h` and `l` move only sideways, so a gate that
  // watched the line alone never ran the scroll follow and the pane could not
  // pan horizontally to reveal text past the right edge.
  let lastPaintedCursorCol = -1;
  /**
   * True while renderLines() runs because the SCROLLER moved, not the cursor.
   *
   * The horizontal follow has to run even when the cursor did NOT move - `h` at
   * column 0, <Home>, `0` and `^` all leave cursor.col where it was, and without
   * that the view could stay parked away from its own caret with no key able to
   * bring it back. But the scroller's own scroll event ALSO lands in
   * renderLines(), so an ungated follow undid every drag of the horizontal
   * scrollbar: the user moved it, the event repainted, the follow saw the caret
   * outside the visible band and snapped scrollLeft straight back - the bar
   * looked frozen.
   *
   * This flag separates the two: a repaint caused by a scroll the USER performed
   * never re-pans, while every keystroke still brings the caret into view. The
   * vertical follow never needed it because it is gated on the cursor LINE
   * changing, which a scroll does not do.
   */
  let paintedFromScroll = false;
  /**
   * One-shot: the next paint must CENTRE the cursor line in the viewport.
   *
   * Set when the engine reports a landed search (view.consumeSearchJump()), and
   * cleared by the paint that performs the centring. A search is the one motion
   * whose target is off-screen by design - the user is asking 'where is this' -
   * so the hit is parked mid-screen instead of just scraped onto the edge, which
   * is the difference between seeing the match in context and seeing only the
   * match. The normal 'keep the cursor on screen' step still runs; this one runs
   * AFTER it and overrides the position.
   */
  let centerScroll = false;
  let resizeObserver: ResizeObserver | null = null;

  // ---- DOM skeleton -------------------------------------------------------
  // There is nothing to build HERE any more: the overlay, the dialog box, its
  // embedded/floating class pair and (for the floating case) role="dialog" plus
  // aria-modal="true" all come from buildDialogChrome immediately below, so the
  // two surfaces cannot drift apart. `root` and `dialog` ARE that builder's
  // elements - they are aliased from the returned chrome a few lines down, which
  // is why no placeholder elements are created first.

  // The dialog BOX - overlay, header, title, dirty dot, close button and the
  // shared searchable path line - is built by src/surfaceCommon.ts, the SAME
  // builder the Monaco editor uses, so toggling VIM VIEW cannot shift the
  // window by a pixel. The aliases below keep every later reference (root,
  // dialog, closeButton, dirtyDot, pathBox) compiling unchanged.
  const chrome = buildDialogChrome({
    fileName: options.fileName,
    filePath: options.filePath,
    embedded,
    overlayClass: embedded ? 'vim-pane-embed' : 'vim-pane-overlay',
    dialogClass: 'vim-pane',
    closeTitle: 'Close'
  });

  const root = chrome.overlay;
  const dialog = chrome.dialog;
  const closeButton = chrome.closeButton;
  // Embedded panes never mount the header (see below), so there is no dot to
  // reach: keeping the null keeps updateDirty's existing guard meaningful.
  const dirtyDot: HTMLSpanElement | null = embedded ? null : chrome.dirtyDot;
  const pathBox = chrome.pathBox;
  // The header is bound HERE rather than inside the mount block below, because
  // two things outside it need the element: the drag-to-move gesture (which
  // listens on the bar for mousedown) and dispose(), which has to detach those
  // listeners again. An embedded pane mounts no header at all, so this is null
  // for it and every use below guards on that.
  const header: HTMLElement | null = embedded ? null : chrome.header;

  // Maximize / restore artwork, built rather than imported as markup so the
  // mark is the SAME one src/fileEditor.ts draws: same namespace, same 14x14
  // box, same 1.5 stroke and the same path data out of src/icons.ts. The two
  // dialogs used to each carry their own glyph while claiming to be the same
  // control, and they did not match.
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const buildIcon = (paths: readonly string[]): SVGSVGElement => {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '1.5');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(path);
    }
    return svg;
  };

  // Mount the header only when NOT embedded: an embedded pane's tab already
  // shows the file name, so a title bar would spend a row repeating it.
  if (header) {
    // Maximize / restore toggle, the SAME control the Monaco dialog puts in its
    // header (src/fileEditor.ts). Without it, toggling a text tab into the
    // modal dialog while vim view was on produced a window whose header simply
    // lacked the button the plain dialog shows.
    //
    // The two dialogs share the `file-editor` root class, so
    // `.file-editor.maximized` in src/workingDir.css already owns the pinned
    // geometry and `.file-editor-max` already owns the button - no new rule is
    // needed.
    const maxButton = document.createElement('button');
    maxButton.className = 'file-editor-max';
    maxButton.type = 'button';
    maxButton.title = 'Maximize to screen';
    maxButton.setAttribute('aria-label', 'Maximize to screen');
    maxButton.setAttribute('aria-pressed', 'false');
    maxButton.appendChild(buildIcon(MAXIMIZE_PATHS));
    maxButton.addEventListener('click', toggleMaximize);
    // Published for toggleMaximize and for dispose(), which both guard on it.
    maxBtn = maxButton;

    // Order is now identical to the Monaco header: title -> dirty dot -> max ->
    // close. The flexible spacer that used to sit between the last control and
    // the close button is GONE: `.file-editor-title` is already the row's
    // grower (flex: 1 1 auto), so a second grower only split the free space
    // with it and parked the max button in the middle of the row instead of
    // beside the close button where the plain dialog shows it.
    header.insertBefore(maxButton, closeButton);
    closeButton.addEventListener('click', () => requestClose());
    dialog.appendChild(header);

    // ---- Drag to move ----
    //
    // Pressing the title bar and dragging moves the dialog inside the app's
    // main work area, exactly like the Monaco dialog this pane replaces when
    // VIM VIEW is on (src/fileEditor.ts). The bar was previously inert here:
    // it carried the title, the maximize toggle and the close button, but no
    // gesture, so a vim dialog could only be maximized or closed and never
    // shifted off whatever it happened to cover.
    //
    // The two listeners are registered on the SAME element the Monaco dialog
    // listens on, and the handlers are function declarations further down (so
    // they are hoisted above this point, the way src/fileEditor.ts wires its
    // own). Double-click still toggles maximize, the native window-title-bar
    // convention both dialogs share.
    header.addEventListener('mousedown', onHeaderMouseDown);
    header.addEventListener('dblclick', onHeaderDoubleClick);
  }

  const surface = document.createElement('div');
  surface.className = 'vim-pane-surface';
  surface.tabIndex = 0;

  const scroller = document.createElement('div');
  scroller.className = 'vim-pane-scroll';

  const sizer = document.createElement('div');
  sizer.className = 'vim-pane-sizer';

  // The LINE-NUMBER GUTTER. It is a sibling of the text viewport rather than a
  // cell inside every row: a row is rebuilt on every repaint, so embedding the
  // number there would re-create it constantly, while a separate column lets the
  // text keep its own left padding and keeps the cursor offset a plain addition
  // of the gutter width. Both live inside the sizer, so they scroll together.
  const gutter = document.createElement('div');
  gutter.className = 'vim-pane-gutter';

  const viewport = document.createElement('div');
  viewport.className = 'vim-pane-viewport';

  const cursorEl = document.createElement('div');
  cursorEl.className = 'vim-pane-cursor';

  sizer.appendChild(gutter);
  sizer.appendChild(viewport);
  sizer.appendChild(cursorEl);
  scroller.appendChild(sizer);
  surface.appendChild(scroller);

  const status = document.createElement('div');
  status.className = 'vim-pane-status';

  const modeEl = document.createElement('span');
  modeEl.className = 'vim-pane-mode';

  const infoEl = document.createElement('span');
  infoEl.className = 'vim-pane-status-info';

  const posEl = document.createElement('span');
  posEl.className = 'vim-pane-status-pos';

  status.appendChild(modeEl);
  status.appendChild(infoEl);
  status.appendChild(posEl);

  const cmdlineEl = document.createElement('div');
  cmdlineEl.className = 'vim-pane-cmdline hidden';

  // Order inside the dialog's flex column: path line, buffer, command line,
  // status line - the same stack the plain editor uses, so the two surfaces do
  // not shift when a tab is toggled between them.
  dialog.appendChild(pathBox.el);
  dialog.appendChild(surface);
  dialog.appendChild(cmdlineEl);
  dialog.appendChild(status);

  // NO BOTTOM BAR, AND NO SAVE BUTTON.
  //
  // This pane used to append a .file-editor-footer strip holding a single Save
  // button. Its embedded Monaco twin (src/fileEditor.ts) deliberately mounts no
  // footer actions at all - an embedded editor is closed by its view-space tab
  // and saved with Ctrl/Cmd+S - so that strip made the vim view a whole footer
  // row taller than the plain view showing the same file, and toggling VIM VIEW
  // moved everything below the panel.
  //
  // Nothing about SAVING changes: the same shared controller still owns it, and
  // it is reachable exactly as before through Ctrl/Cmd+S (see onKeyDown), the
  // Ex command ':w', and ':wq' / ':x', which save and then close. What the
  // controller has to say - 'Saving...', 'Saved', or the failure text - is
  // reported on the STATUS LINE at the foot of the pane, which is the same place
  // the embedded Monaco editor reports it, because that is the only part of the
  // footer the editor keeps too.

  root.appendChild(dialog);
  parent.appendChild(root);

  // ---- rendering ----------------------------------------------------------
  /**
   * The active selection, or null when no visual mode is running.
   *
   * The engine keeps its anchor private, so the pane records it when the mode
   * ENTERS a visual mode - startVisual() anchors on the cursor, so the cursor at
   * that instant IS the anchor. Because the range is normalised here, 'o'
   * (swap ends) keeps drawing the same region.
   */
  const selection = (): VimSelection | null => {
    const mode = view.getMode();
    if (mode !== 'visual' && mode !== 'visual-line') return null;
    const anchor = visualAnchor;
    if (!anchor) return null;
    const cur = view.getCursor();
    const startFirst = anchor.line < cur.line
      || (anchor.line === cur.line && anchor.col <= cur.col);
    const a: Cursor = startFirst
      ? { line: anchor.line, col: anchor.col }
      : { line: cur.line, col: cur.col };
    const b: Cursor = startFirst
      ? { line: cur.line, col: cur.col }
      : { line: anchor.line, col: anchor.col };
    if (mode === 'visual-line') {
      a.col = 0;
      const len = (view.getLines()[b.line] ?? '').length;
      b.col = Math.max(0, len - 1);
    }
    return { a, b, linewise: mode === 'visual-line' };
  };

  /** Append a run of text, wrapped in a token span when it carries a class. */
  const appendRun = (parent: HTMLElement, text: string, className: string): void => {
    if (text.length === 0) return;
    if (className.length === 0) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    parent.appendChild(span);
  };

  /** The selected column range of one line, or null when it is not selected. */
  const selectionRange = (
    sel: VimSelection | null,
    lineIndex: number,
    length: number
  ): { start: number; end: number } | null => {
    if (!sel) return null;
    if (lineIndex < sel.a.line || lineIndex > sel.b.line) return null;
    // A linewise selection covers the whole line, including an empty one.
    if (sel.linewise) return { start: 0, end: length };
    const start = Math.min(lineIndex === sel.a.line ? sel.a.col : 0, length);
    const rawEnd = lineIndex === sel.b.line ? sel.b.col + 1 : length;
    const end = Math.min(Math.max(start, Math.min(rawEnd, length)), length);
    return { start, end };
  };

  /**
   * What sits BEHIND the characters of a row: the hit the cursor is on, or any
   * other hit of the current search pattern (`hlsearch`).
   *
   * The visual selection is NOT one of these kinds - it travels as its own
   * argument because it WINS: a selected hit keeps the selection colour, the
   * way Vim paints it, while the syntax colour inside stays visible.
   */
  type OverlayKind = 'none' | 'search' | 'search-current';
  const OVERLAY_NONE: OverlayKind = 'none';

  /** CSS class for a background kind; '' means "nothing behind these chars". */
  const overlayClass = (kind: OverlayKind): string => {
    if (kind === 'search-current') return 'vim-pane-search vim-pane-search-current';
    if (kind === 'search') return 'vim-pane-search';
    return '';
  };

  /**
   * Build the per-column background grid for ONE line.
   *
   * A grid rather than a list of ranges because the sources OVERLAP: the same
   * characters can be inside the visual selection AND inside a search hit, and
   * two hits can overlap each other. One entry per column turns "who paints this
   * character" into a lookup instead of an interval-arithmetic problem.
   *
   * The hit the CURSOR is on is picked out first: `n` / `N` park the cursor on a
   * match, so "the cursor is inside it" is exactly "this is the current hit" -
   * the engine keeps no current-match index of its own.
   */
  const buildOverlays = (
    length: number,
    matches: SearchMatch[],
    cursor: Cursor | null,
    lineIndex: number
  ): OverlayKind[] => {
    const grid: OverlayKind[] = [];
    for (let i = 0; i < length; i++) grid.push(OVERLAY_NONE);
    if (matches.length === 0) return grid;

    let current: SearchMatch | null = null;
    if (cursor && cursor.line === lineIndex) {
      for (const m of matches) {
        if (cursor.col >= m.start && cursor.col < m.end) {
          current = m;
          break;
        }
      }
    }

    for (const m of matches) {
      const kind: OverlayKind = m === current ? 'search-current' : 'search';
      const from = Math.max(0, Math.min(m.start, length));
      const to = Math.max(from, Math.min(m.end, length));
      for (let i = from; i < to; i++) {
        // The current hit beats an ordinary one: a pattern that matches itself
        // (`aa` inside `aaa`) would otherwise let the later, ordinary range
        // repaint the very characters the cursor sits on.
        if (kind === 'search-current' || grid[i] === OVERLAY_NONE) grid[i] = kind;
      }
    }
    return grid;
  };

  /**
   * Append `text` - a slice of one row - with its background and syntax class.
   *
   * The flat text content of the row must stay the buffer line byte for byte:
   * domPoint() measures a column with a Range over the row's text nodes, so a
   * split or a wrapper must never add or drop a character.
   */
  const paintSegment = (
    row: HTMLDivElement,
    text: string,
    className: string,
    kind: OverlayKind,
    selected: boolean
  ): void => {
    if (text.length === 0) return;
    const background = selected ? 'vim-pane-sel' : overlayClass(kind);
    if (background.length === 0) {
      appendRun(row, text, className);
      return;
    }
    const span = document.createElement('span');
    span.className = background;
    appendRun(span, text, className);
    row.appendChild(span);
  };

  /**
   * Paint columns [from, to) of one TOKEN run, split wherever the background
   * changes - selected, lit by the search, or plain.
   *
   * A run of identically-painted characters becomes ONE span (the same reason
   * appendRun() merges neighbouring token runs), so a long hit is not a span per
   * character and the DOM stays small on a large file.
   */
  const emitColumns = (
    row: HTMLDivElement,
    text: string,
    from: number,
    to: number,
    className: string,
    range: { start: number; end: number } | null,
    overlays: OverlayKind[]
  ): void => {
    let segStart = from;
    let segKind: OverlayKind = OVERLAY_NONE;
    let segSelected = false;
    for (let i = from; i < to; i++) {
      const selected = range !== null && i >= range.start && i < range.end;
      // A selected character carries the selection colour and NOTHING else, so
      // the search paint is suppressed under it rather than layered on top.
      const kind: OverlayKind = selected ? OVERLAY_NONE : overlays[i];
      if (i > from && (kind !== segKind || selected !== segSelected)) {
        paintSegment(row, text.slice(segStart, i), className, segKind, segSelected);
        segStart = i;
      }
      segKind = kind;
      segSelected = selected;
    }
    paintSegment(row, text.slice(segStart, to), className, segKind, segSelected);
  };

  /**
   * Append one buffer line: its TOKEN runs, the visual selection and every
   * `hlsearch` hit painted OVER them, or plain text when highlighting is off.
   *
   * The runs come from src/vimHighlight.ts and are already clipped to the line.
   * Two independent backgrounds can cover a character - the selection and a
   * search hit - so each run is walked COLUMN by column and split where the
   * combination changes; token colour and background therefore coexist instead
   * of one replacing the other (a selected OR search-lit keyword stays blue).
   *
   * `filled` walks the line from left to right and emits any gap as uncoloured
   * text, so a tokenizer that does not cover every column can never make part of
   * the buffer disappear from the screen.
   */
  const paintLine = (
    row: HTMLDivElement,
    text: string,
    lineIndex: number,
    sel: VimSelection | null,
    tokens: HighlightToken[] | null,
    matches: SearchMatch[],
    cursor: Cursor | null
  ): void => {
    const range = selectionRange(sel, lineIndex, text.length);
    const overlays = buildOverlays(text.length, matches, cursor, lineIndex);
    if (text.length === 0) {
      // An empty line still needs a glyph to hold the row open, and a selected
      // empty line needs a painted cell so the selection stays visible on it.
      if (range) {
        const span = document.createElement('span');
        span.className = 'vim-pane-sel';
        span.textContent = ' ';
        row.appendChild(span);
      } else {
        row.textContent = '\u200b';
      }
      return;
    }
    // No tokens - highlighting off, an unknown extension or a pruned grammar -
    // degrades to the single uncoloured run this pane drew before.
    const runs: HighlightToken[] = tokens && tokens.length > 0
      ? tokens
      : [{ start: 0, end: text.length, text, type: '', className: '' }];
    let filled = 0;
    for (const run of runs) {
      const from = Math.max(filled, Math.min(run.start, text.length));
      const to = Math.max(from, Math.min(run.end, text.length));
      if (to <= from) continue;
      if (from > filled) appendRun(row, text.slice(filled, from), '');
      // The run is walked column by column: the selection AND the search hits
      // both paint BEHIND the characters, so a run can need splitting at any
      // position where either of them changes.
      emitColumns(row, text, from, to, run.className, range, overlays);
      filled = to;
    }
    if (filled < text.length) appendRun(row, text.slice(filled), '');
    // A selection that starts past the last character (virtual edit at the end
    // of a line) has no run to wrap, so it gets a painted cell of its own.
    if (range && range.start >= text.length) {
      const tail = document.createElement('span');
      tail.className = 'vim-pane-sel';
      tail.textContent = ' ';
      row.appendChild(tail);
    }
  };

  // ---- Highlight-availability retry -----------------------------------
  // monaco.editor.tokenize() answers with plaintext rows while a language's
  // grammar is still registering, so the FIRST paint of a pane opened inside
  // that window comes back colourless. src/vimHighlight.ts no longer caches a
  // colourless run, so the next repaint picks the colours up - but an idle tab
  // never repaints on its own: the user opens a file, scrolls nothing, types
  // nothing, and the file simply stays plain (the reported "sometimes a code
  // file is not highlighted in vim mode").
  //
  // This schedule makes the pane retry itself, at most a few frames of work,
  // and only while it is still colourless. The bound matters: an unregistered
  // language is colourless FOREVER, and an unbounded retry would then repaint
  // the buffer every frame for as long as the tab stays open.
  const HIGHLIGHT_RETRY_LIMIT = 3;
  let highlightRetries = 0;
  let highlightRetryFrame: number | null = null;

  const scheduleHighlightRetry = (): void => {
    if (disposed || !highlightOn) return;
    if (highlightRetries >= HIGHLIGHT_RETRY_LIMIT) return;
    if (highlightRetryFrame !== null) return;
    highlightRetries++;
    highlightRetryFrame = window.requestAnimationFrame(() => {
      highlightRetryFrame = null;
      // A frame scheduled before dispose() must not touch a disposed engine.
      if (disposed) return;
      renderLines();
    });
  };

  /** Repaint the visible rows, the cursor, the status line and the cmdline. */
  const renderLines = (): void => {
    const lines = view.getLines();
    const total = lines.length;
    sizer.style.height = Math.max(1, total) * LINE_HEIGHT + 'px';

    const scrollTop = scroller.scrollTop;
    const viewHeight = scroller.clientHeight > 0 ? scroller.clientHeight : 320;
    const first = Math.max(0, Math.floor(scrollTop / LINE_HEIGHT) - OVERSCAN);
    const last = Math.min(
      total,
      Math.ceil((scrollTop + viewHeight) / LINE_HEIGHT) + OVERSCAN
    );
    const sel = selection();
    // Read the cursor BEFORE the loop: the gutter marks the current line, so
    // the row painter needs to know where it is.
    const cursor = view.getCursor();

    // ---- Horizontal extent ----------------------------------------------
    // The sizer is as wide as the WIDEST rendered line, not the window, so a
    // long line really does extend past the right edge and the horizontal
    // scrollbar has something to scroll. Without this the stylesheet's
    // width:100% capped the content at the pane's own width and `l` could walk
    // the cursor over text that was simply never reachable on screen.
    //
    // minWidth (not width) keeps 100% as a FLOOR, so a buffer of short lines
    // still fills the pane instead of shrinking to the text. caretCells()
    // converts buffer columns to screen cells, so tabs and wide characters are
    // measured the same way the cursor is positioned, and PAD_X is counted on
    // both sides to match .vim-pane-line's padding.
    let widestCell = 0;
    for (let i = first; i < last; i++) {
      const cells = caretCells(lines[i] ?? '', (lines[i] ?? '').length);
      if (cells > widestCell) widestCell = cells;
    }
    widestCell = Math.max(widestCell, caretCells(lines[cursor.line] ?? '', cursor.col) + 1);
    sizer.style.minWidth =
      'calc(var(--vim-gutter-w, 0px) + ' + (PAD_X * 2) + 'px + '
      + widestCell + 'ch + 2ch)';

    // ---- Gutter ---------------------------------------------------------
    // Numbers follow the engine's own option, so ':set nonumber' hides them
    // without the pane keeping a second, competing flag.
    const showNumbers = view.getOption('number') !== false;
    sizer.classList.toggle('vim-pane-no-gutter', !showNumbers);
    if (showNumbers) {
      // The column is sized to the WIDEST number it must show, so the text does
      // not shift sideways when the buffer crosses a power of ten.
      const digits = String(Math.max(1, total)).length;
      sizer.style.setProperty('--vim-gutter-ch', String(digits));
      gutter.textContent = '';
      for (let i = first; i < last; i++) {
        const num = document.createElement('div');
        num.className = 'vim-pane-lineno';
        if (i === cursor.line) num.classList.add('vim-pane-lineno-current');
        num.style.top = i * LINE_HEIGHT + 'px';
        num.textContent = String(i + 1);
        gutter.appendChild(num);
      }
    } else {
      gutter.textContent = '';
    }

    viewport.textContent = '';
    // Tokenize the WHOLE buffer, once per paint.
    //
    // This used to pass only the visible window (`lines.slice(first, last)`),
    // which cannot colour correctly: a grammar carries state from line to line,
    // so a window that starts in the middle of a block comment has no way to
    // know it is inside one - the rows came back as code and painted as code.
    // tokenizeLines() now runs the grammar over the entire buffer and returns
    // one row per line, so this result is indexed by the ABSOLUTE line number
    // below.
    //
    // The cost is paid once per paint rather than once per visible line, and
    // src/vimHighlight.ts memoises the run keyed on the buffer text: a scroll or
    // a resize - the repaints that do not change the text - reuse the matrix and
    // do no tokenizer work at all.
    const highlighted = highlightOn ? tokenizeLines(lines, languageId) : null;
    for (let i = first; i < last; i++) {
      const row = document.createElement('div');
      row.className = 'vim-pane-line';
      row.style.top = i * LINE_HEIGHT + 'px';
      // The ABSOLUTE buffer line, so a mouse selection can be mapped back onto
      // the buffer (see domPoint below) without re-deriving it from pixel rows.
      row.dataset.line = String(i);
      // A line's runs are absent when highlighting is off, so paintLine falls
      // back to the plain single run it always drew.
      //
      // INDEXED ABSOLUTELY: tokenizeLines() runs over the WHOLE buffer, so its
      // result is one row per buffer line and `i` is already the buffer line.
      // This used to be `highlighted[i - first]` - the relative index left over
      // from when the tokenizer was fed only the visible window. Once `first`
      // grew past 0 (i.e. as soon as the view scrolled) every row was painted
      // with the tokens of line `i - first` instead of line `i`, so colours slid
      // up the buffer and grew more wrong the further the user scrolled.
      const line = highlighted ? highlighted[i] : null;
      // EVERY hit of the current search pattern on this row, not just the one
      // the cursor is on - that is what `hlsearch` means, and getSearchMatches()
      // answers [] when there is no pattern, the option is off or ':noh' was run.
      // The cursor is passed so the hit it sits on can be painted brighter.
      paintLine(
        row,
        lines[i] ?? '',
        i,
        sel,
        line ? line.tokens : null,
        view.getSearchMatches(i),
        cursor
      );
      viewport.appendChild(row);
    }

    // NOTHING ON SCREEN CAME OUT COLOURED although highlighting is ON.
    //
    // That is the signature of tokenizing before the file's grammar finished
    // registering (see src/vimHighlight.ts, which no longer caches such a run).
    // Every visible row is checked, not just the first: a window of blank or
    // comment-free lines can legitimately paint nothing but default foreground
    // while the rest of the buffer is coloured.
    //
    // The retry is SCHEDULED rather than looped for the same reason: an
    // unregistered language stays colourless forever, and scheduleHighlightRetry
    // caps itself at a few frames so such a pane cannot repaint every frame.
    if (highlightOn && highlighted) {
      let paintedColour = false;
      for (let i = first; i < last && !paintedColour; i++) {
        const row = highlighted[i];
        if (!row) continue;
        for (const token of row.tokens) {
          if (token.className.length > 0) {
            paintedColour = true;
            break;
          }
        }
      }
      if (!paintedColour) scheduleHighlightRetry();
    }

    const mode = view.getMode();
    const lineText = lines[cursor.line] ?? '';
    const ch = cursor.col < lineText.length ? lineText.charAt(cursor.col) : '';
    const block = mode === 'normal' || mode === 'visual' || mode === 'visual-line';
    cursorEl.className = 'vim-pane-cursor'
      + (block ? ' vim-pane-cursor-block' : ' vim-pane-cursor-bar')
      + (ch === '' ? ' vim-pane-cursor-empty' : '');
    cursorEl.textContent = block ? ch : '';
    // The cursor is positioned over the TEXT, so it starts after the gutter;
    // --vim-gutter-w is set by the stylesheet and collapses to 0 when numbers
    // are off (see .vim-pane-no-gutter), which keeps this arithmetic valid in
    // both states without the pane tracking the width itself.
    //
    // The column is converted from BUFFER columns to SCREEN CELLS by
    // caretCells(): in insert mode cursor.col is the INSERTION index (a valid
    // position one past the last character - see setCursorInsert() in
    // src/vimView.ts), and a buffer column only equals a cell while every
    // preceding character is single width and none of them is a tab. Multiplying
    // cursor.col by 'ch' therefore drew the caret short of the text on any
    // tab-indented line and left of it on CJK text - most visible while typing,
    // because every keystroke repaints. For plain ASCII it returns cursor.col
    // unchanged, so nothing that already lined up moves.
    cursorEl.style.left =
      'calc(var(--vim-gutter-w, 0px) + ' + PAD_X + 'px + '
      + caretCells(lineText, cursor.col) + 'ch)';
    cursorEl.style.top = cursor.line * LINE_HEIGHT + 'px';

    // Keep the cursor on screen, the way Vim scrolls to it.
    //
    // The VERTICAL half runs ONLY when the cursor LINE changed. Without that
    // condition it undid every mouse-wheel scroll: the wheel scrolled
    // .vim-pane-scroll, the scroll event called renderLines(), and the
    // arithmetic yanked the view straight back to the cursor line. The wheel
    // appeared to do nothing on any buffer longer than the pane, while `j` / `k`
    // still scrolled correctly because they CHANGE the cursor line.
    //
    // lastPaintedCursorLine starts at -1, so the first paint still positions the
    // view around the initial cursor.
    if (cursor.line !== lastPaintedCursorLine || cursor.col !== lastPaintedCursorCol) {
      lastPaintedCursorLine = cursor.line;
      lastPaintedCursorCol = cursor.col;
      const top = cursor.line * LINE_HEIGHT;
      if (top < scroller.scrollTop) {
        scroller.scrollTop = top;
      } else if (top + LINE_HEIGHT > scroller.scrollTop + viewHeight) {
        scroller.scrollTop = top + LINE_HEIGHT - viewHeight;
      }
    }

    // CENTRE THE HIT A SEARCH LANDED ON.
    //
    // Runs AFTER the follow above and overrides it, because the two answer
    // different questions: the follow asks 'is the caret visible at all' (the
    // minimum a motion needs), while a search asks 'show me what matched', and a
    // match scraped onto the bottom edge shows the caret without showing the
    // line's context. Parking the row mid-viewport is what Vim does on a search
    // jump, and it is why a hit near the top or bottom of a file still gets a
    // readable amount of the file around it.
    //
    // The clamp is what makes it honest at the buffer's edges: half a screen
    // above the first line is not scrollable, so the target is limited to the
    // real range (0 .. contentHeight - viewHeight). A buffer shorter than the
    // viewport yields maxTop 0 and nothing moves - the row is already visible,
    // which is the requirement. The flag is ONE-SHOT so the centre happens on
    // the paint that follows the search and NEVER again: without clearing it,
    // every later scroll event would re-centre and the wheel would be unable to
    // move the view at all (the exact shape of the horizontal-scroll bug the
    // paintedFromScroll flag above exists to prevent).
    if (centerScroll) {
      centerScroll = false;
      const contentHeight = Math.max(1, total) * LINE_HEIGHT;
      const maxTop = Math.max(0, contentHeight - viewHeight);
      const target = cursor.line * LINE_HEIGHT - (viewHeight - LINE_HEIGHT) / 2;
      scroller.scrollTop = Math.max(0, Math.min(Math.round(target), maxTop));
    }

    // Horizontal follow, the way Vim sidescrolls - deliberately OUTSIDE the
    // gate above, and that is the whole fix for a pane that could not be
    // brought back.
    //
    // `h` at column 0, <Left> and <Home> at column 0 in insert mode, `0`, `^`
    // and `b` on the first word all leave cursor.col UNCHANGED, so a gate that
    // only watched 'did the cursor move' skipped the pan entirely. And once the
    // cursor is at column 0 there is no key left that could move it further
    // left, so nothing could re-trigger the pan: the view stayed scrolled away
    // from its own caret with no way back, which is exactly the reported state.
    //
    // It runs on every KEY-driven paint, and is SKIPPED while the scroller is
    // being scrolled (see paintedFromScroll): a drag of the horizontal
    // scrollbar fires the scroll event, which repaints, and a follow that ran
    // then would snap the view straight back to the caret - the bar looked
    // frozen and could not be moved at all. A scroll the USER performed is a
    // deliberate position, so it is never undone; a scroll the CARET asks for
    // still happens on the very next key.
    //
    // The target is ABSOLUTE, not a relative scrollLeft += delta. The caret is
    // measured where it is, the band is the scroller's CLIENT box - the border
    // and the vertical scrollbar are NOT part of the visible area, so the caret
    // can no longer be parked underneath the scrollbar - and the result is
    // clamped to the real scrollable range instead of drifting by a fraction of
    // a cell per keystroke and overshooting into a value the browser silently
    // shortens.
    if (!paintedFromScroll) {
      const cursorRect = cursorEl.getBoundingClientRect();
      const scrollerRect = scroller.getBoundingClientRect();
      const portLeft = scrollerRect.left + scroller.clientLeft;
      const bandRight = portLeft + scroller.clientWidth;
      // The gutter is STICKY at the left edge of the scrollport and paints an
      // OPAQUE background over the text (see .vim-pane-gutter), so the columns
      // behind the numbers are not visible screen. Counting them as part of the
      // band parked the caret UNDERNEATH its own line number and the pane then
      // considered it on screen, which stopped the pan a gutter-width early.
      //
      // The mask does not stop at the column's edge: its box-shadow extends
      // PAD_X further right, which is what keeps the 8px gap Monaco shows
      // between the numbers and the text once the buffer is panned. That strip
      // is opaque screen too, so the band has to grow by it - otherwise the
      // caret is 'visible' while it is actually hidden under the shadow.
      // Keeping the two in step in ONE place is why PAD_X appears here rather
      // than a second literal.
      //
      // Once ':set nonumber' collapses the column it measures 0, leaving only
      // PAD_X - which is still exactly the text's own left padding - so neither
      // state needs a special case.
      const bandLeft = portLeft + gutter.getBoundingClientRect().width + PAD_X;
      // One character of context on the side being panned to, the way `h` / `l`
      // keep a column visible in Vim. The CHARACTER advance is used rather than
      // cursorRect.width: a bar cursor is a couple of pixels wide, which would
      // leave the caret flush against the edge.
      const margin = Math.max(1, Math.round(measureCharWidth()));
      const maxScroll = Math.max(0, scroller.scrollWidth - scroller.clientWidth);
      let target = scroller.scrollLeft;
      if (cursorRect.right > bandRight) {
        target = scroller.scrollLeft + (cursorRect.right - bandRight) + margin;
      } else if (cursorRect.left < bandLeft) {
        // At column 0 the line start AND the gutter come back into view, so
        // nothing of the buffer stays hidden on the left; anywhere else the pane
        // keeps one column of context instead of pinning the caret to the edge.
        target = cursor.col === 0
          ? 0
          : scroller.scrollLeft - (bandLeft - cursorRect.left) - margin;
      }
      target = Math.max(0, Math.min(target, maxScroll));
      if (target !== scroller.scrollLeft) {
        scroller.scrollLeft = target;
      }
    }

    modeEl.textContent = MODE_LABEL[mode] ?? mode.toUpperCase();
    modeEl.className = 'vim-pane-mode vim-pane-mode-' + mode;
    const pending = view.getStatusLine();
    const parts = [pending, statusMsg].filter((s) => s.length > 0);
    infoEl.textContent = parts.join('  ');
    posEl.textContent = (cursor.line + 1) + ':' + (cursor.col + 1)
      + '  ' + options.fileName;

    const inCmdline = mode === 'cmdline';
    cmdlineEl.classList.toggle('hidden', !inCmdline);
    if (inCmdline) {
      cmdlineEl.textContent = view.getCmdlineType() + view.getCmdline();
    }
  };

  /**
   * Repaint the buffer and let the shared controller re-derive the dirty state.
   *
   * The dirty flag, its baseline comparison, the change-only notification to
   * options.onDirtyChange and the title dot are all owned by `saves`
   * (createSaveController, src/surfaceCommon.ts) now, so this pane only has to
   * repaint and forward. `saves` is null until the controller is built below,
   * which is why the forward is guarded.
   */
  const refresh = (): void => {
    if (disposed) return;
    renderLines();
    if (saves) saves.refresh();
  };

  /** Show a transient message on the status line. */
  const setStatus = (text: string): void => {
    statusMsg = text;
    renderLines();
  };

  // ---- CLIPBOARD ---------------------------------------------------------
  //
  // Two clipboards, deliberately bridged:
  //
  //   the OS clipboard   so text moves between this pane and anything else on
  //                      the machine - another editor, a browser, a terminal;
  //   the unnamed register  so Vim's own `p` works, and so a yank in ONE vim
  //                      pane can be pasted in ANOTHER (that register is shared
  //                      process-wide by src/vimView.ts).
  //
  // Every copy and cut below goes through the ENGINE (y, yy, d, dd) instead of
  // reading the buffer directly, which is what keeps the two in step: those
  // commands already write the shared unnamed register, so the pane only has to
  // read it back and hand it to the OS. Doing it the other way round - building
  // the text here - would duplicate the engine's notion of a linewise range and
  // drift from what `p` would actually paste.

  /**
   * A mouse-drag selection, resolved onto the BUFFER.
   *
   * `start` is inclusive and `end` exclusive, matching String#slice. `linewise`
   * means the range covers its first and last line completely, which is what a
   * cut can delete with `dd`.
   */
  type DomHighlight = {
    text: string;
    start: Cursor;
    end: Cursor;
    linewise: boolean;
  };

  /**
   * Resolve one DOM position to a buffer position.
   *
   * The rows carry their absolute buffer line (see renderLines), so the line
   * comes straight from the element. The column is the LENGTH of the text before
   * the offset, measured with a Range rather than by walking child nodes - that
   * way a row split into many token spans needs no special handling. An empty
   * row holds a zero-width placeholder, so a position inside it maps to column 0
   * instead of the placeholder's own width.
   */
  const domPoint = (node: Node | null, offset: number): Cursor | null => {
    if (!node) return null;
    const el = node.nodeType === Node.ELEMENT_NODE
      ? (node as HTMLElement)
      : node.parentElement;
    const row = el ? el.closest('.vim-pane-line') as HTMLElement | null : null;
    if (!row || !viewport.contains(row)) return null;
    const line = Number(row.dataset.line);
    if (!Number.isFinite(line)) return null;

    const text = (view.getLines()[line] ?? '');
    if (text.length === 0) return { line, col: 0 };

    let col = 0;
    try {
      const probe = document.createRange();
      probe.selectNodeContents(row);
      probe.setEnd(node, offset);
      col = probe.toString().length;
    } catch {
      return null;
    }
    // Clamp: the DOM text may hold a zero-width placeholder, and a virtual
    // trailing cell can push the offset one past the buffer line.
    return { line, col: Math.max(0, Math.min(col, text.length)) };
  };

  /**
   * The mouse-drag selection as a buffer range, or null when there is none.
   *
   * The TEXT is rebuilt from the buffer instead of taken from
   * Selection#toString(): an empty line is painted with a zero-width space, and
   * a selection can include a virtual trailing cell, so the DOM string is not
   * the buffer string. Reading the range and slicing `view.getLines()` keeps
   * copy byte-exact.
   */
  const domSelectionRange = (): DomHighlight | null => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
    const a = domPoint(sel.anchorNode, sel.anchorOffset);
    const b = domPoint(sel.focusNode, sel.focusOffset);
    if (!a || !b) return null;

    const before = a.line < b.line || (a.line === b.line && a.col <= b.col);
    const start = before ? a : b;
    const end = before ? b : a;
    if (start.line === end.line && start.col === end.col) return null;

    const lines = view.getLines();
    const parts: string[] = [];
    if (start.line === end.line) {
      parts.push((lines[start.line] ?? '').slice(start.col, end.col));
    } else {
      parts.push((lines[start.line] ?? '').slice(start.col));
      for (let i = start.line + 1; i < end.line; i++) parts.push(lines[i] ?? '');
      parts.push((lines[end.line] ?? '').slice(0, end.col));
    }
    const text = parts.join('\n');
    if (text.length === 0) return null;

    const linewise = start.col === 0
      && (lines[end.line] ?? '').length <= end.col;
    return { text, start, end, linewise };
  };

  /**
   * Ctrl/Cmd+C over a MOUSE selection: put exactly the highlighted text on the
   * clipboard.
   *
   * Returns false when there is no mouse selection, so the caller falls back to
   * the vim register path.
   */
  const copyDomHighlight = (): boolean => {
    const hit = domSelectionRange();
    if (!hit) return false;
    writeClipboard(hit.text);
    const count = hit.text.split('\n').length;
    setStatus(count > 1 ? 'Copied ' + count + ' lines' : 'Copied selection');
    return true;
  };

  /**
   * Ctrl/Cmd+X over a MOUSE selection: copy exactly the highlighted text, then
   * delete exactly that range from the buffer.
   *
   * The deletion is fed to the ENGINE as an ordinary visual-mode command
   * (`v`, motions, `d`) rather than written through setText(): setText resets
   * the buffer, the cursor AND the undo history, so a cut done that way could
   * not be undone and would throw away the registers. Driving `v` + `d` keeps
   * undo, the unnamed register and the numbered registers behaving exactly as
   * if the user had selected the text themselves.
   *
   * Returns false when there is no mouse selection (caller falls back) or when
   * the range could not be described with motions.
   */
  const cutDomHighlight = (): boolean => {
    const hit = domSelectionRange();
    if (!hit) return false;

    const lines = view.getLines();
    const { start, end } = hit;

    if (hit.linewise) {
      // Whole lines: `Ndd` from the first one. This is the common case for a
      // drag that spans full rows.
      const count = end.line - start.line + 1;
      view.setCursor({ line: start.line, col: 0 });
      view.feedKeys(String(count) + 'dd');
    } else if (start.line === end.line) {
      // Single line: charwise visual over the highlighted run.
      const length = end.col - start.col;
      if (length <= 0) return false;
      view.setCursor({ line: start.line, col: start.col });
      view.feedKeys('v' + 'l'.repeat(length - 1) + 'd');
    } else {
      // Multi-line: extend the charwise selection down, then across. `j` keeps
      // the column (clamped), so the last line is reached before moving to the
      // end column; a selection that ends at column 0 stops at the END of the
      // previous line, which `$` expresses directly.
      let down = end.line - start.line;
      let across = end.col;
      const endsAtLineStart = end.col === 0;
      if (endsAtLineStart) {
        down -= 1;
        across = (lines[start.line + down] ?? '').length;
      }
      view.setCursor({ line: start.line, col: start.col });
      let seq = 'v' + 'j'.repeat(Math.max(0, down));
      seq += endsAtLineStart ? '$' : '0' + 'l'.repeat(across);
      view.feedKeys(seq + 'd');
    }

    writeClipboard(hit.text);
    const count = hit.text.split('\n').length;
    setStatus(count > 1 ? 'Cut ' + count + ' lines' : 'Cut selection');
    return true;
  };

  /**
   * Copy whatever the engine just placed in the unnamed register.
   *
   * A LINEWISE register is written with its trailing newline, because that is
   * what makes the text paste as whole lines in another application; a charwise
   * one is written verbatim.
   */
  const copyTextNow = (what: string): void => {
    const reg = view.getUnnamedRegister();
    if (reg.text.length === 0) {
      setStatus('Nothing to copy');
      return;
    }
    writeClipboard(reg.linewise ? reg.text + '\n' : reg.text);
    const count = reg.text.split('\n').length;
    setStatus(count > 1 ? 'Copied ' + count + ' lines' : 'Copied ' + what);
  };

  /**
   * Ctrl/Cmd+C: yank the selection (visual mode) or the current line (normal).
   *
   * Works in a READ-ONLY pane too - yanking never changes the buffer - which is
   * the same rule READ_ONLY_KEYS applies to `y`.
   */
  const copyToClipboard = (): void => {
    if (disposed) return;
    // A MOUSE-DRAG selection wins: the user highlighted concrete text, so that
    // exact text is what goes to the clipboard. This deliberately runs BEFORE
    // any key is fed - previously Ctrl+C always yanked `yy` in normal mode,
    // which copied the whole cursor line and ignored the highlight (the bug
    // this fixes). It also leaves the unnamed register untouched.
    if (copyDomHighlight()) {
      window.getSelection()?.removeAllRanges();
      return;
    }
    const modeBefore = view.getMode();
    const visual = modeBefore === 'visual' || modeBefore === 'visual-line';
    // `y` leaves visual mode with the range yanked; `yy` takes the cursor line.
    // Both paths land in the shared unnamed register.
    view.feedKeys(visual ? 'y' : 'yy');
    syncVisualAnchor(modeBefore);
    copyTextNow(visual ? 'selection' : 'line');
    refresh();
  };

  /**
   * Ctrl/Cmd+X: delete the selection or current line, and copy what was cut.
   *
   * The delete is the engine's `d` / `dd`, so the unnamed register, the numbered
   * registers and the undo history all behave exactly as if the user had typed
   * the command - including `p` pasting the cut text in another pane.
   */
  const cutToClipboard = (): void => {
    if (disposed) return;
    if (readOnly) {
      setStatus('Read-only');
      return;
    }
    // A MOUSE-DRAG selection wins here too: cut exactly what is highlighted and
    // nothing else. It runs BEFORE any key is fed, so the vim register path
    // (`d` / `dd`, i.e. the whole cursor line) can no longer fire on a
    // highlight. The delete is driven through the engine, so undo and the
    // registers still work as usual.
    if (cutDomHighlight()) {
      window.getSelection()?.removeAllRanges();
      refresh();
      return;
    }
    const modeBefore = view.getMode();
    const visual = modeBefore === 'visual' || modeBefore === 'visual-line';
    view.feedKeys(visual ? 'd' : 'dd');
    syncVisualAnchor(modeBefore);
    copyTextNow(visual ? 'selection' : 'line');
    refresh();
  };

  /**
   * Insert OFF-CLIPBOARD text at the cursor.
   *
   * The text is parked in the unnamed register first and then inserted BY THE
   * ENGINE - `p` in normal/visual mode, CTRL-R " while inserting. Feeding the
   * characters straight into feedKeys() is not an option: in normal mode every
   * one of them would be interpreted as a COMMAND, so pasting `delete me` would
   * press d, e, l, ... and edit the buffer into nonsense.
   *
   * A trailing newline means the text arrived as whole lines (that is how a
   * linewise yank is put on the clipboard), so it is stripped here and replayed
   * as a linewise register, which is what makes `p` open a new line below
   * instead of dumping text mid-line.
   */
  const pasteText = (text: string): void => {
    if (disposed || text.length === 0) return;
    if (readOnly) {
      setStatus('Read-only');
      return;
    }
    // The buffer is LF internally (src/vimView.ts splits on '\n'), so CRLF from
    // a Windows clipboard has to be normalised or the pasted lines end in \r.
    let body = normalize(text);
    const linewise = body.endsWith('\n');
    if (linewise) body = body.slice(0, -1);
    if (body.length === 0) return;

    view.setUnnamedRegister(body, linewise);
    const mode = view.getMode();
    if (mode === 'insert' || mode === 'replace') {
      // CTRL-R " inserts the register inline, turning its line breaks into real
      // ones; the engine handles the cursor movement.
      view.feedKeys('\x12"');
    } else if (mode === 'cmdline') {
      // Same command works on the ':' line (|c_CTRL-R|).
      view.feedKeys('\x12"');
    } else {
      view.feedKeys('p');
    }
    refresh();
  };

  // ---- MOUSE -------------------------------------------------------------

  /**
   * Width of ONE character in the buffer's font, in CSS pixels.
   *
   * Measured from the viewport's own computed font rather than assumed: the
   * pane's font stack (Consolas / Cascadia Mono / Courier New) resolves to
   * whichever face the machine actually has, and the advance differs between
   * them. A hard-coded width would make a click land one column off on some
   * machines and be exact on others.
   *
   * Cached because it only changes if the FONT does, and a click is not the
   * place to re-measure a canvas each time.
   */
  let charWidth = 0;
  const measureCharWidth = (): number => {
    if (charWidth > 0) return charWidth;
    try {
      const style = window.getComputedStyle(viewport);
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.font = (style.fontStyle || 'normal') + ' ' + (style.fontWeight || '400')
          + ' ' + (style.fontSize || '13px') + ' ' + (style.fontFamily || 'monospace');
        const w = ctx.measureText('M').width;
        if (w > 0) charWidth = w;
      }
    } catch {
      // No canvas (or a blocked context): fall through to the approximation.
    }
    if (charWidth <= 0) {
      // A typical monospace advance at 13px. Only used when the font could not
      // be measured at all, and it still lands the cursor NEAR the pointer
      // rather than at column 0.
      charWidth = 8;
    }
    return charWidth;
  };

  /**
   * Click inside the buffer: put the cursor where the pointer is.
   *
   * THE MODE IS NOT TOUCHED. A click is a positioning gesture, not a mode
   * switch - clicking while inserting must keep inserting, which is also what
   * Vim does with the mouse when 'mouse' includes a. Only the CLAMP differs by
   * mode, because normal mode keeps the cursor ON a character (last valid
   * column is length-1) while insert mode may sit one past the end, which is
   * where the next typed character goes.
   *
   * The listener is attached to the SCROLLER, not to the sizer, so a click in
   * the empty space below a short file still moves the cursor to the last line
   * instead of doing nothing - the sizer is only as tall as the buffer.
   */
  const onClick = (ev: MouseEvent): void => {
    if (disposed) return;
    // Primary button only; the middle button is left for autoscroll and the
    // right button belongs to the context menu.
    if (ev.button !== 0) return;

    // A DRAG that produced a real DOM selection is the user selecting text to
    // copy, not positioning the cursor. 'click' still fires after such a drag,
    // so without this guard the selection would survive but the cursor would
    // jump - and in a read-only pane that jump is the only visible effect.
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed && sel.toString().length > 0) return;

    // Leave a half-typed ':' or '/' command alone: clicking must not silently
    // reposition the buffer underneath a command that is about to run.
    if (view.getMode() === 'cmdline') return;

    const lines = view.getLines();
    const total = Math.max(1, lines.length);

    // clientY -> line. The sizer sits inside the scroller and its bounding rect
    // already accounts for the current scroll offset, so no scrollTop
    // arithmetic is needed here.
    const sizerRect = sizer.getBoundingClientRect();
    const line = Math.max(0, Math.min(
      Math.floor((ev.clientY - sizerRect.top) / LINE_HEIGHT),
      total - 1
    ));

    // clientX -> column. The text starts PAD_X inside the viewport, which is
    // itself offset by the gutter (.vim-pane-viewport's left), so the viewport's
    // own rect is the origin. Math.round gives the usual 'which character am I
    // nearest to' feel rather than flooring.
    const viewportRect = viewport.getBoundingClientRect();
    const cw = measureCharWidth();
    let col = Math.max(0, Math.round((ev.clientX - viewportRect.left - PAD_X) / cw));

    const text = lines[line] ?? '';
    const inserting = view.getMode() === 'insert' || view.getMode() === 'replace';
    const maxCol = inserting ? text.length : Math.max(0, text.length - 1);
    col = Math.min(col, maxCol);

    view.setCursor({ line, col });
    refresh();
    // Keep the keyboard on the buffer, so a click does not cost the next key.
    surface.focus();
  };

  // THE SAVE / DIRTY STATE MACHINE, shared with the Monaco dialog. Built HERE,
  // after setStatus and setBusy's targets exist: createSaveController calls its
  // seams from its own constructor, so assigning `saves` any earlier would hit
  // the temporal dead zone before the pane was usable.
  //
  // What is vim-specific is exactly what is passed in: how the text is read (the
  // engine's LF buffer), what a save actually writes (that buffer with the
  // file's own line ending restored), where the status goes, and which controls
  // get disabled while a save is in flight.
  saves = createSaveController({
    fileName: options.fileName,
    save: options.save,
    onSaved: options.onSaved,
    onDirtyChange: options.onDirtyChange,
    isReadOnly: readOnly,
    // This pane shows 'Saved' until the next edit clears it, so the controller
    // must not run its own 1.5 s clear timer.
    autoClearStatusMs: 0,
    // The LF form, the same form the baseline is stored in. Comparing the CRLF
    // payload instead would leave a CRLF file permanently dirty.
    getText: () => view.getText(),
    getPayloadText: () => (eol === '\n' ? view.getText() : view.getLines().join(eol)),
    // Adopt a text another surface persisted (markSaved) or one read back
    // from disk (reloadFromDisk). The previous `readOnly` guard is gone on
    // purpose: a VIEW-ONLY pane is a legitimate destination for the 500 ms
    // refresh thread, which must be able to show a file that changed on disk
    // while it is being read. A read-only pane has no save path, so markSaved
    // is the only other caller and it is unreachable for one.
    setText: (text) => {
      if (view.getText() !== text) view.setText(text);
      renderLines();
    },
    // The status line here is text-only (the mode/position cells carry the rest),
    // so the seam is declared with the one parameter this pane renders.
    setStatus: (text) => setStatus(text),
    // There is no Save BUTTON to disable any more (the bottom bar is gone), so
    // the in-flight state has nothing to act on here: 'Saving...' is already on
    // the status line, and the pane's keys are not routed through a disabled
    // control. The parameter is kept - and underscore-prefixed so the compiler
    // stays quiet - because the shared controller always calls this seam with
    // both values and the signature is the editor's.
    setBusy: (_busyState, dirtyState) => {
      // The dot lives in the header, which an embedded pane does not mount.
      if (dirtyDot) dirtyDot.classList.toggle('hidden', !dirtyState);
    }
  });

  // The incoming buffer may already carry unsaved edits - the view space passes
  // savedContent when it re-hosts a live buffer - so the baseline the controller
  // seeded from `content` is replaced with the text the buffer was last saved as.
  saves.setBaseline(initialBaseline);

  /**
   * Keep the engine's 'lines' option equal to the REAL viewport.
   *
   * The engine treats 'lines' as the window height: CTRL-F / CTRL-B page by it
   * and CTRL-D / CTRL-U take half of it. Its built-in default is 20 - the
   * height of a classic terminal - which has nothing to do with how many rows
   * this pane is actually showing, so a half-screen scroll would move a fixed
   * 10 rows no matter how tall or short the pane is. Measuring the scroller
   * before a key is processed keeps CTRL-D / CTRL-U at half of what the user
   * sees, which is what Vim does.
   */
  const syncWindowHeight = (): void => {
    if (disposed) return;
    const h = scroller.clientHeight;
    if (h <= 0) return;
    const lines = Math.max(1, Math.floor(h / LINE_HEIGHT));
    if (view.getOption('lines') === lines) return;
    view.setOption('lines', lines);
  };

  // ---- Drag to move -----------------------------------------------------
  //
  // Pressing the title bar and dragging MOVES the dialog inside the app's main
  // work area, like a native window title bar - the same gesture, the same
  // clamping and the same pinning step as src/fileEditor.ts, so the two dialogs
  // that paint the SAME box behave identically when picked up.
  //
  // Only the floating, non-maximized dialog moves: a maximized box is pinned by
  // the stylesheet, and an embedded pane has no header to press.
  //
  // Every gesture function is a DECLARATION rather than a const arrow because
  // the header's listeners are registered far above this point, in the mount
  // block - declarations hoist, arrow constants would hit the temporal dead
  // zone the moment the dialog opened.

  /**
   * The top edge of the work area: the app's header band (model tab bar + dock
   * header), published as --app-header-height by src/renderer.ts. It keeps a
   * dragged dialog from sliding up under the native window controls.
   */
  function headerBandTop(): number {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--app-header-height');
    const px = parseFloat(raw);
    return Number.isFinite(px) ? px : 0;
  }

  function onHeaderMouseDown(ev: MouseEvent): void {
    if (disposed || maximized || ev.button !== 0) return;
    // Let the header's own controls (maximize, close) and the searchable path
    // box keep their normal click/drag behaviour instead of starting a window
    // move. The path box is a sibling of the header, but a selector here costs
    // nothing and keeps the guard honest if the box is ever moved into the bar.
    if (ev.target instanceof Element && ev.target.closest('button, input, a, .path-box')) return;

    // Capture the dialog's CURRENT box before switching to fixed positioning, so
    // the first move does not jump: the default dialog is flex-CENTRED, and
    // pinning it needs an explicit left/top derived from that same rect.
    const rect = dialog.getBoundingClientRect();
    moveOffsetX = ev.clientX - rect.left;
    moveOffsetY = ev.clientY - rect.top;
    userLeft = rect.left;
    userTop = rect.top;
    // Remember the size HERE, before any inline style is written, and use this
    // same pair for the whole gesture. The box is not border-box, so feeding a
    // re-measured offsetWidth back into style.width on every mousemove adds the
    // padding and the border again and the dialog grows while it is dragged; a
    // size captured once cannot ratchet. rect gives the exact fractional box,
    // which keeps the pinning step from rounding a hairline off the width.
    moveWidth = rect.width;
    moveHeight = rect.height;
    movePinned = false;
    headerDragMoved = false;

    dialog.classList.add('moving');
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMoveMove);
    window.addEventListener('mouseup', onMoveEnd);
    ev.preventDefault();
  }

  function onMoveMove(ev: MouseEvent): void {
    if (disposed) return;
    // The size measured at mousedown, NOT dialog.offsetWidth/offsetHeight: those
    // describe the OUTER box (content + padding + border) and writing them back
    // into style.width on every frame would add the frame again, so the dialog
    // grew a pixel or two per mousemove while it was dragged.
    const w = moveWidth;
    const h = moveHeight;
    const bandTop = headerBandTop();

    // Desired top-left from the pointer, then clamped so the dialog stays inside
    // the app's main work area: below the header band and within the window on
    // the right/bottom. The width is kept fully on screen so the close /
    // maximize buttons never leave the viewport.
    const maxLeft = Math.max(0, window.innerWidth - w);
    const maxTop = Math.max(bandTop, window.innerHeight - h);
    let left = ev.clientX - moveOffsetX;
    let top = ev.clientY - moveOffsetY;
    left = Math.min(Math.max(left, 0), maxLeft);
    top = Math.min(Math.max(top, bandTop), maxTop);

    userLeft = Math.round(left);
    userTop = Math.round(top);
    hasUserPos = true;
    headerDragMoved = true;

    // Switch from the flex-CENTRED default to an explicit fixed position. The
    // captured size is pinned too, so converting the box into fixed positioning
    // does not resize it.
    //
    // The size is written ONCE per gesture (movePinned) rather than on every
    // frame: re-applying an unchanged width/height is pointless work and, more
    // importantly, it is what used to let a rounded measurement creep into the
    // box and inflate it. Only the position keeps changing from here on.
    if (!movePinned) {
      dialog.style.position = 'fixed';
      dialog.style.margin = '0';
      dialog.style.width = w + 'px';
      dialog.style.height = h + 'px';
      userWidth = w;
      userHeight = h;
      movePinned = true;
    }
    dialog.style.left = userLeft + 'px';
    dialog.style.top = userTop + 'px';
  }

  function onMoveEnd(): void {
    if (disposed) return;
    dialog.classList.remove('moving');
    document.body.style.userSelect = '';
    window.removeEventListener('mousemove', onMoveMove);
    window.removeEventListener('mouseup', onMoveEnd);
    // One repaint after the move settles: this pane paints its own rows from the
    // scroller's measured height (there is no automaticLayout to re-measure for
    // it), so a moved window is asked to lay itself out once more.
    syncWindowHeight();
    renderLines();
  }

  /**
   * Double-click on the title bar toggles maximize / restore, the way a native
   * window title bar behaves - matching the Monaco dialog.
   *
   * A double-click that lands on one of the header's buttons (maximize, close)
   * is IGNORED so those buttons keep their own click semantics: the browser
   * fires their single click first, and a second toggle here would fight it.
   */
  function onHeaderDoubleClick(ev: MouseEvent): void {
    if (disposed) return;
    if (ev.target instanceof Element && ev.target.closest('button')) return;
    // A double-click that followed an actual drag must not also toggle: moving
    // the window and maximizing it in one gesture would be surprising. Reset the
    // flag so the NEXT clean double-click toggles normally.
    if (headerDragMoved) {
      headerDragMoved = false;
      return;
    }
    toggleMaximize();
  }

  // THE SAVE PATH now lives in `saves` (createSaveController,
  // src/surfaceCommon.ts): the same machine the Monaco dialog runs, so the
  // in-flight guard, the 'Saving...' / 'Saved' / failure reporting on the
  // status line and the onSaved fan-out have one implementation instead of
  // two. Only the VIM-specific part stays here - what a payload IS - and that
  // is handed in as the controller's getPayloadText seam (the LF buffer with
  // the file's own line ending restored, so a CRLF file survives an edit-and-
  // save round trip). Nothing in this file joins lines or touches the baseline
  // any more; every caller goes through `saves?.performSave()`.

  /**
   * Pin the floating dialog to the work area and back.
   *
   * The geometry belongs to the stylesheet (.file-editor.maximized in
   * src/workingDir.css, the SAME rule the Monaco dialog uses), so this handler
   * only flips the class and keeps the button describing what a click does
   * next. The two steps afterwards are what the Monaco side gets for free from
   * `automaticLayout: true`: this pane derives its visible row count from the
   * scroller's height and paints every row itself, so it has to re-measure and
   * repaint when the box changes size - otherwise a maximized buffer would keep
   * the row count of the 55vh window it grew out of.
   *
   * A FUNCTION declaration, not a const arrow: the header's click listener is
   * registered far above this point and relies on hoisting, exactly as
   * src/fileEditor.ts wires its own toggle.
   */
  function toggleMaximize(): void {
    if (disposed) {
      return;
    }
    maximized = !maximized;
    dialog.classList.toggle('maximized', maximized);

    // A dragged inline size OR position would beat the stylesheet's .maximized
    // geometry, so both are dropped while pinned and re-applied on restore,
    // putting the dialog back exactly where the user left it - the same step
    // src/fileEditor.ts performs, and the reason a moved dialog must remember
    // its box at all.
    if (maximized) {
      dialog.style.position = '';
      dialog.style.margin = '';
      dialog.style.width = '';
      dialog.style.height = '';
      dialog.style.left = '';
      dialog.style.top = '';
    } else if (hasUserPos) {
      dialog.style.position = 'fixed';
      dialog.style.margin = '0';
      dialog.style.left = userLeft + 'px';
      dialog.style.top = userTop + 'px';
      if (userWidth > 0 && userHeight > 0) {
        dialog.style.width = userWidth + 'px';
        dialog.style.height = userHeight + 'px';
      }
    }

    if (maxBtn) {
      // Rebuilt, not innerHTML-swapped: the initial mark is an <svg> element
      // assembled by buildIcon, so the restore state has to be assembled the
      // same way or the two states would differ in more than their paths.
      maxBtn.textContent = '';
      maxBtn.appendChild(buildIcon(maximized ? RESTORE_PATHS : MAXIMIZE_PATHS));
      const label = maximized ? 'Restore size' : 'Maximize to screen';
      maxBtn.title = label;
      maxBtn.setAttribute('aria-label', label);
      maxBtn.setAttribute('aria-pressed', maximized ? 'true' : 'false');
    }
    syncWindowHeight();
    renderLines();
  }

  /** Dispose the pane, detach it and tell the host exactly once. */
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    surface.removeEventListener('keydown', onKeyDown);
    // The paste listener is detached with the keydown one: a toggled-away tab
    // must not leave a handler behind that would insert clipboard text into a
    // pane whose engine has already been abandoned.
    surface.removeEventListener('paste', onPaste);
    // NOTE the element: the click listener was attached to the SCROLLER (see the
    // wiring below), not to `surface`, so it has to come off the same element it
    // went on. Removing it from `surface` would quietly do nothing and leave a
    // click handler repainting a disposed pane.
    scroller.removeEventListener('click', onClick);
    // The header's maximize toggle is wired only for the floating dialog, so
    // it is detached on the same guard that decided to build it. Removing a
    // listener that was never added is a no-op anyway, but leaving the button
    // out of the teardown would keep pointing at a removed dialog.
    if (maxBtn) {
      maxBtn.removeEventListener('click', toggleMaximize);
      maxBtn = null;
    }
    // The drag-to-move listeners come off the header they went on, and the
    // gesture listeners live on WINDOW while a drag is active - closing the
    // dialog mid-drag has to detach those too, or a handler would keep pointing
    // at a removed dialog (removing an absent listener is a no-op, so the
    // unconditional calls are safe for a pane that was never dragged).
    if (header) {
      header.removeEventListener('mousedown', onHeaderMouseDown);
      header.removeEventListener('dblclick', onHeaderDoubleClick);
    }
    window.removeEventListener('mousemove', onMoveMove);
    window.removeEventListener('mouseup', onMoveEnd);
    // An interrupted drag may still have text selection suppressed.
    document.body.style.userSelect = '';
    // The path box owns a debounce timer, a document-level click listener and
    // an open dropdown; disposing the pane has to take all of that with it or a
    // toggled-away tab would leave a live search field behind.
    pathBox.dispose();
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    // Leave the 500 ms refresh thread (src/fileRefresh.ts) BEFORE the element
    // goes away: a tick already in flight must not be handed a buffer whose
    // engine has been abandoned, and the registration would otherwise outlive
    // the pane that asked for it.
    if (unsubscribeRefresh) {
      unsubscribeRefresh();
      unsubscribeRefresh = null;
    }
    root.remove();
    try {
      options.onClose?.();
    } catch (e) {
      console.error('[vimTextPane] onClose handler failed', e);
    }
  };

  /**
   * Close the pane, asking first while the buffer is dirty.
   *
   * The prompt itself is the controller's: confirmDiscard() answers true for a
   * clean buffer and for a read-only pane, so the pane no longer tests `dirty`
   * or `readOnly` itself and the wording cannot drift from the Monaco dialog's.
   */
  const requestClose = (): void => {
    if (disposed) return;
    if (saves && !saves.confirmDiscard()) return;
    dispose();
  };

  /** Track the visual anchor across a mode transition. */
  const syncVisualAnchor = (previous: VimMode): void => {
    const mode = view.getMode();
    const nowVisual = mode === 'visual' || mode === 'visual-line';
    const wasVisual = previous === 'visual' || previous === 'visual-line';
    if (nowVisual && !wasVisual) visualAnchor = view.getCursor();
    else if (!nowVisual) visualAnchor = null;
  };

  // ---- key handling -------------------------------------------------------
  const onKeyDown = (ev: KeyboardEvent): void => {
    if (disposed) return;

    // ---- CLIPBOARD SHORTCUTS ---------------------------------------------
    //
    // Handled HERE, above keyToVimKey(), because that function turns every
    // Ctrl+letter into a control character and then preventDefault()s it - so
    // without this block the OS clipboard would never be touched at all (and
    // Ctrl+C in insert mode was being converted to Esc).
    //
    // In CMDLINE mode none of the three is intercepted: CTRL-C has to reach the
    // engine there so it can abandon the ':' prompt, which is Vim's own binding
    // and the only way out of a half-typed command.
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && view.getMode() !== 'cmdline') {
      const lower = ev.key.toLowerCase();
      if (lower === 'c') {
        ev.preventDefault();
        copyToClipboard();
        return;
      }
      if (lower === 'x') {
        ev.preventDefault();
        cutToClipboard();
        return;
      }
      if (lower === 'v') {
        // NOT preventDefault()ed, on purpose. Reading the clipboard
        // programmatically needs a permission this renderer may not hold, while
        // the browser's own paste EVENT always carries the data - so the key is
        // left to the default action and onPaste below does the insert. This is
        // also why Ctrl+V is no longer literal-insert: the paste event is the
        // only reliable way in. CTRL-V in NORMAL mode (block-visual) is
        // untouched, because that arrives without the ctrlKey/metaKey branch.
        return;
      }
    }

    // Ctrl/Cmd+S saves from any mode: the one non-Vim shortcut this pane adds.
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && ev.key.toLowerCase() === 's') {
      ev.preventDefault();
      void saves?.performSave();
      return;
    }
    // Never swallow the browser/window chords (close tab, quit, new window).
    if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
      const lower = ev.key.toLowerCase();
      if (lower === 'w' || lower === 'q' || lower === 'n' || lower === 't') return;
    }

    const modeBefore = view.getMode();
    const key = keyToVimKey(ev, modeBefore);
    if (key === null) return;

    // A view-only pane takes motions, searches, visual mode and yanking, but no
    // command that could change the buffer, and only navigation Ex commands.
    if (readOnly) {
      if (modeBefore === 'cmdline') {
        const submit = key === '\r' || key === '\n';
        if (submit && !READ_ONLY_EX.test(view.getCmdline().trim())) {
          ev.preventDefault();
          view.feedKeys('\x1b');
          refresh();
          return;
        }
      } else if (!READ_ONLY_KEYS.has(key)) {
        ev.preventDefault();
        return;
      }
    }

    ev.preventDefault();
    // AND STOP THE EVENT HERE.
    //
    // preventDefault() only cancels the BROWSER default (the caret jumping to
    // some scroll position, a character being typed into a focused control);
    // the event itself still bubbles to every keydown listener on an ancestor,
    // document or window, and those are what react to a bare <Esc> by moving
    // the keyboard off the buffer - the file-name tab then takes the focus ring
    // and the caret stops being drawn, the 'pressing Esc sometimes highlights
    // the tab' report. A key this pane has taken is the BUFFER's key, so no
    // outer listener is entitled to see it.
    //
    // The deliberate pass-throughs above are unaffected: Ctrl/Cmd+V and the
    // w / q / n / t browser chords RETURN before this line, so those still reach
    // the browser and the app's own shortcuts exactly as before.
    ev.stopPropagation();

    const wasCmdline = modeBefore === 'cmdline';
    const cmdText = wasCmdline ? view.getCmdline().trim() : '';
    const isSubmit = key === '\r' || key === '\n';

    // CTRL-D / CTRL-U take their distance from 'lines' AT INTERPRETATION
    // TIME, so the measured height has to be current before the key is fed.
    syncWindowHeight();
    view.feedKeys(key);
    // A search that LANDED asks for the hit to be parked mid-screen. The engine
    // reports it once through consumeSearchJump(), which covers `/`, `?`, `n`,
    // `N`, `*` and `#` alike because they all go through searchFrom(); a search
    // that found nothing leaves the flag clear so the view never moves.
    if (view.consumeSearchJump()) {
      centerScroll = true;
    }
    syncVisualAnchor(modeBefore);

    const quit = view.isQuitRequested();
    if (quit) view.clearQuit();

    // The engine's :w only clears its OWN modified flag - persisting is the
    // host's job - so the command is detected from the public cmdline.
    if (wasCmdline && isSubmit) {
      const wantsWrite = /^w(!|\s|$)/.test(cmdText);
      const wantsWriteQuit = /^(wq!?|x!?|xit|exit)$/.test(cmdText);
      if (wantsWriteQuit) {
        // The controller already refuses a save for a read-only pane or when the
        // caller supplied no callback, and it resolves either way, so this branch
        // only has to close once the attempt has settled - the same save-then-
        // close order the pane had before. Without a controller (impossible once
        // the pane is mounted) quitting degrades to a plain close.
        if (!saves) {
          requestClose();
          return;
        }
        void saves.performSave().then(() => requestClose());
        return;
      }
      if (wantsWrite) {
        void saves?.performSave();
      }
    }

    if (quit) {
      requestClose();
      return;
    }
    refresh();
    // KEEP THE CARET IN THE BUFFER.
    //
    // A key the pane handled is the BUFFER's key, but nothing above guarantees
    // the keyboard stays here: a keydown listener on document/window - capture
    // phase in particular, which runs BEFORE this handler and therefore cannot
    // be stopped by the stopPropagation() above - may react to a bare <Esc> by
    // moving the keyboard somewhere else (the file-name tab ends up with the
    // focus ring and the caret is no longer drawn, which is exactly the
    // reported 'pressing Esc in normal mode sometimes highlights the tab').
    //
    // Re-asserting the focus AFTER the key has been interpreted puts the
    // keyboard back where the cursor is, so <Esc> can only ever affect the
    // engine's own pending-input state - never the caret's position on screen.
    // It cannot fight a deliberate move either: every other focusable control
    // in this pane (the path box, the close button) is reached by a CLICK, and
    // a click never runs through this handler.
    if (document.activeElement !== surface) {
      surface.focus();
    }
  };

  /**
   * Insert whatever TEXT the OS clipboard holds, via the browser's paste event.
   *
   * This is the receiving half of Ctrl/Cmd+V. The key itself is deliberately not
   * intercepted (see the clipboard branch in onKeyDown): reading the clipboard
   * programmatically with navigator.clipboard.readText() needs a permission this
   * renderer may not hold and would fail silently, while the paste EVENT always
   * carries the data - so the browser's default action is allowed to run and the
   * text is taken from clipboardData here.
   *
   * preventDefault() is called ONLY when there is text to insert. A paste that
   * carries a file or an image is not this pane's business, and swallowing it
   * would quietly break the behaviour src/attachment.ts implements for the very
   * same event - so those pastes are left to bubble.
   */
  const onPaste = (ev: ClipboardEvent): void => {
    if (disposed) return;
    const data = ev.clipboardData;
    if (!data) return;
    const text = data.getData('text/plain');
    if (text.length === 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    pasteText(text);
    // The engine now holds the text; keep the surface focused so the next key
    // reaches it rather than whatever was focused before the paste.
    surface.focus();
  };

  surface.addEventListener('keydown', onKeyDown);
  surface.addEventListener('paste', onPaste);
  surface.addEventListener('mousedown', () => surface.focus());
  // A SCROLL THE USER PERFORMED IS NEVER UNDONE.
  //
  // This listener is the repaint for every scrollbar drag and every wheel
  // notch, and the 'keep the cursor visible' step inside renderLines() moves
  // scrollLeft to follow the caret. Running that on a scroll the user just
  // performed put the view straight back where it came from, so the horizontal
  // scrollbar could not be moved at all (the vertical half was already gated on
  // the cursor LINE changing, which is why the wheel worked).
  //
  // paintedFromScroll marks exactly this call, and the horizontal follow skips
  // itself while the mark is set. try/finally keeps the mark from leaking into
  // the next paint if a repaint ever throws.
  scroller.addEventListener('scroll', () => {
    paintedFromScroll = true;
    try {
      renderLines();
    } finally {
      paintedFromScroll = false;
    }
  });
  // The CLICK listener lives on the scroller, not on the sizer: the sizer is
  // only as tall as the buffer, so a click in the empty space below a short file
  // would otherwise land on nothing. Registered here and detached in dispose().
  scroller.addEventListener('click', onClick);
  if (!embedded) {
    // A click on the dimmed backdrop closes the dialog, like openFileEditor.
    root.addEventListener('mousedown', (ev) => {
      if (ev.target === root) requestClose();
    });
  }
  if (typeof ResizeObserver === 'function') {
    // A resized pane is a different window height, so the engine's 'lines'
    // must be re-measured before the next CTRL-D / CTRL-U is interpreted.
    //
    // The re-measure is NOT run inside the notification callback. Both
    // syncWindowHeight() and renderLines() write to the sizer DOM, so doing
    // that during the batch can queue another notification for the same frame,
    // which the browser reports as 'ResizeObserver loop completed with
    // undelivered notifications' (webpack-dev-server then paints it as an error
    // overlay - visible when closing a view-space tab resizes the scroller).
    // Two guards make that impossible, mirroring src/imageViewer.ts:
    //
    //   1. the callback only RECORDS the size and defers the work to the next
    //      animation frame, which also coalesces the burst of notifications a
    //      pane drag or a tab close produces;
    //   2. an unchanged content box is ignored outright, so a pass that changes
    //      nothing cannot re-arm the observer.
    let observedW = -1;
    let observedH = -1;
    let resizeFrame: number | null = null;
    resizeObserver = new ResizeObserver((entries) => {
      if (disposed) return;
      // Read the size from the reported entry instead of measuring the DOM, so
      // the callback stays free of forced synchronous layout work.
      const rect = entries.length > 0 ? entries[entries.length - 1].contentRect : null;
      const width = rect ? Math.round(rect.width) : -1;
      const height = rect ? Math.round(rect.height) : -1;
      if (width === observedW && height === observedH) return;
      observedW = width;
      observedH = height;
      if (resizeFrame !== null) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = null;
        // A frame scheduled before dispose() must not touch a disposed engine.
        if (disposed) return;
        syncWindowHeight();
        renderLines();
      });
    });
    resizeObserver.observe(scroller);
  }

  // ---- public handle ------------------------------------------------------
  const handle: VimTextPaneHandle = {
    el: root,
    close: () => requestClose(),
    // The dirty flag and the baseline now live in the shared controller, which
    // keeps this handle a thin passthrough rather than a second source of truth.
    isDirty: () => (saves ? saves.isDirty() : false),
    // The engine's buffer is LF; the file's own separator is restored on the
    // way out so a CRLF file survives an edit-and-save round trip, matching
    // src/fileEditor.ts. getSavedContent below deliberately stays NORMALISED:
    // the view space normalises savedContent on the way back in, and an LF
    // baseline is what keeps the dirty comparison stable for a CRLF file.
    getContent: () => (disposed ? '' : (eol === '\n' ? view.getText() : view.getLines().join(eol))),
    getSavedContent: () => (disposed || !saves ? '' : saves.getBaseline()),
    // The receiving end of VimTextPaneOptions.onSaved: the host forwards a save
    // performed by ANOTHER surface of the same file here, so this buffer adopts
    // it (normalised, like every other baseline in this pane) and stops
    // reporting unsaved changes for text that already reached disk. The
    // `disposed` guard stays on this side: a stale handle must never touch a
    // disposed engine.
    markSaved: (content: string) => {
      if (disposed || !saves) return;
      saves.markSaved(normalize(content ?? ''));
    },
    // The receiving end of the 500 ms refresh thread (src/fileRefresh.ts).
    //
    // The guards mirror FileEditorHandle.reloadFromDisk: a disposed pane, a
    // save in flight and a DIRTY buffer each mean the file on disk is not a
    // newer version of what should be on screen, so the call returns without
    // touching anything.
    //
    // The change test is made on the NORMALISED text. The engine's buffer is
    // LF internally (src/vimView.ts splits on '\n') while `content` arrives with
    // the file's own line endings, so comparing the raw strings would report a
    // difference on every tick for any CRLF file and repaint the pane - caret
    // and all - twice a second for no reason.
    //
    // When it does fire, the CURSOR and the SCROLL OFFSET are captured first
    // and restored afterwards: setText() replaces the whole buffer, which
    // resets the engine's cursor and repaints from the top. Without the restore
    // a file that changed elsewhere would yank the reader back to line 1, and
    // the whole point of this refresh is to stay unobtrusive.
    reloadFromDisk: (content: string) => {
      if (disposed || !saves) return;
      if (saves.isSaving()) return;
      if (saves.isDirty()) return;

      const next = normalize(content ?? '');
      if (view.getText() === next) return;

      const cursor = view.getCursor();
      const scrollTop = scroller.scrollTop;
      const scrollLeft = scroller.scrollLeft;

      // markSaved moves the buffer AND the baseline in one step, so the dirty
      // comparison never runs with the new text measured against the old
      // baseline - which would light up the unsaved marker for a frame.
      saves.markSaved(next);

      view.setCursor(cursor);
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
      refresh();
    },
    focus: () => surface.focus()
  };

  // Join the 500 ms refresh thread, exactly like the Monaco editor does
  // (src/fileEditor.ts). Registering HERE is what keeps the view space free of
  // per-surface wiring and, more importantly, what covers the floating dialog
  // a tab toggles into: openModal hands back no handle, so nothing outside this
  // module could ever cancel the subscription again.
  const unsubscribeRefreshThunk = registerRefreshTarget({
    filePath: options.filePath,
    kind: 'text',
    skip: () => {
      if (disposed || !saves) {
        return true;
      }
      return saves.isSaving() || saves.isDirty();
    },
    apply: (payload) => {
      if (typeof payload.content === 'string') {
        handle.reloadFromDisk(payload.content);
      }
    }
  });
  unsubscribeRefresh = unsubscribeRefreshThunk;

  // Measure the pane before the first paint, so the very first CTRL-D /
  // CTRL-U already pages by the real window height instead of the engine's
  // 20-line default.
  syncWindowHeight();
  refresh();
  // Vim always starts in NORMAL mode, with the buffer focused.
  window.setTimeout(() => {
    if (!disposed) surface.focus();
  }, 0);

  return handle;
}

export default openVimTextPane;
