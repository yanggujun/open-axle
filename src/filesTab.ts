/**
 * filesTab.ts - the 'Files' tab for the RIGHT-side dock.
 *
 * Shows the CURRENT working directory as a scrollable listing whose look
 * mirrors the 'Change Dir' folder-chooser dialog (see workingDir.css).
 *
 * LOCAL working directories list BOTH folders and files (folders first), via
 * the window.axle.listEntries bridge.
 *
 * REMOTE (ssh://) working directories list their entries via the
 * window.axle.listRemoteDir bridge. When called with includeFiles=true the
 * bridge returns { path, dirs, error } where each `dirs` entry is a name that
 * ends with '/' for DIRECTORIES and does not for files (this is derived from
 * `ls -1Ap`; the marker is preserved by src/main.ts). The view therefore splits
 * those entries on the trailing '/' and renders folders with the FOLDER glyph
 * (expandable: clicking one lazily lists its children using '/'-joined remote
 * paths) and files with the FILE glyph, mirroring the LOCAL listing. The
 * resolved remote path is shown in the editable path box as
 * 'ssh://<server><path>'.
 *
 * The tab also hosts the '...' (Change Dir) button and an EDITABLE current-dir
 * path box. The '...' button opens the folder chooser (via the handler
 * registered with setFilesChangeDirHandler). The path box lets the user type a
 * directory directly: on Enter/blur the typed path is handed to the handler
 * registered with setFilesSetDirHandler, which verifies it and, when valid,
 * switches the active model's working directory (the box reverts on failure).
 *
 * Folders stay expandable: clicking a folder row lazily lists its children on
 * first expand, so the existing folder-open/navigation behaviour is preserved.
 *
 * The listing follows the ACTIVE model: renderer.ts calls setFilesModelName()
 * whenever the active model changes and refreshFiles() whenever the working
 * directory changes, so the panel always reflects the model currently in focus.
 *
 * Presentation lives in src/workingDir.css (.files-card*, .files-item*).
 */

import type { RightTabContext, RightTabInstance } from './rightWorkspace';
import {
  getFileIcon,
  FILE_NEW_ICON_PATH,
  FILE_NEW_FOLDER_ICON_PATH,
  FILE_COPY_ICON_PATH,
  FILE_PASTE_ICON_PATH,
  FILE_RENAME_ICON_PATH,
  FILE_GIT_VIEW_ICON_PATH,
  FILE_DELETE_ICON_PATH,
  FILE_MORE_ACTIONS_ICON_PATH,
  FILE_DOUBLE_DOWN_ICON_PATH,
  VIEW_ICON_PATHS
} from './icons';
import { openFileEditor } from './fileEditor';
import { openImageViewer } from './imageViewer';
// Image entries are ALSO offered to the chat box: a drag that starts on one
// carries its path under FILES_IMAGE_DRAG_MIME, which the chat input turns back
// into bytes through axle.readImageFile (see src/attachment.ts).
import { FILES_IMAGE_DRAG_MIME, isImageFileName } from './attachment';
// The tabbed area between the chat and the right dock. openInViewSpace returns
// FALSE only when it declined the request (area missing, or the area cannot
// render the requested kind), which is the cue to fall back to the modal
// dialogs above. The header's modal button is a one-shot action, not a mode,
// so it never diverts a request away from the view space.
//
// Both the 'Edit' and the 'View' item now ask the view space FIRST and
// unconditionally for a text file: text-ness is already proven by the main
// process (canEditFile / canViewFile run the byte sniffing classifier in
// common.ts), so the renderer's extension-only mirror isTextFilePath is no
// longer consulted here - it answered false for a readable file with an
// unlisted or absent extension (Makefile, .gitignore, README, ...) and sent it
// to a modal dialog. isMarkdownFilePath still gates the RENDERED-markdown
// preview, which only .md/.markdown may use.
import { openInViewSpace, isMarkdownFilePath, isViewOnlyTextFilePath } from './viewSpace';
import { showGitView } from './gitView';
import { openHtmlPreview } from './htmlPreview';
// The shared searchable path box (src/pathBox.ts). The Files tab mounts the
// EDITABLE-PATH variant of that same control: it is the directory box, and the
// magnifier inside it turns the very same field into a file search.
import { buildPathBox } from './pathBox';
import type { PathBoxHandle } from './pathBox';

/** The dock tab id used to open this view. */
export const FILES_TAB_ID = 'files';

/** A single directory entry returned by the bridge. */
export interface DirEntry {
  name: string;
  type: 'file' | 'folder';
}

/** Result of listing a remote directory. */
export interface RemoteDirResult {
  path: string;
  dirs: string[];
  error: string;
}

/** Bridge methods used by this view (subset of window.axle). */
interface FilesBridge {
  getWorkingDirInfo(
    modelName?: string
  ): Promise<
    | { kind: 'local'; path: string }
    | { kind: 'remote'; serverName: string; path: string }
  >;
  listEntries(dir: string): Promise<DirEntry[]>;
  listRemoteDir(serverName: string, remotePath?: string, includeFiles?: boolean, modelName?: string): Promise<RemoteDirResult>;
  /**
   * Ask the main process to watch a LOCAL directory for filesystem changes.
   * One watcher per directory (non-recursive). Remote ssh:// paths are ignored.
   */
  watchDir(dir: string): Promise<boolean>;
  /** Stop watching a LOCAL directory (folder collapsed or view torn down). */
  unwatchDir(dir: string): Promise<boolean>;
  /** Stop watching every directory (working dir change or view disposal). */
  unwatchAll(): Promise<boolean>;
  /**
   * Subscribe to filesystem-change events from the main process. Each payload
   * carries the directory that changed. Returns an unsubscribe function.
   */
  onFsChanged(callback: (data: { dir: string }) => void): () => void;
  /**
   * Ask the main process whether a file can be opened in the 'Edit' dialog.
   * The check needs fs and the shared byte sniffer, so it only runs in main.
   */
  canEditFile(
    filePath: string,
    modelName?: string
  ): Promise<{ editable: boolean; reason: string; }>;
  /** Read a file as RAW text (no code fence) for the 'Edit' dialog. */
  readFileRaw(
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; content?: string; error?: string; }>;
  /** Persist text edited in the 'Edit' dialog. */
  writeFileRaw(
    filePath: string,
    content: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; }>;
  /**
   * Ask the main process whether a file can be shown by the 'View' menu item.
   * The image whitelist lives in the shared helpers (which import fs), so the
   * verdict is computed in main. Only the extension is inspected, so the answer
   * is available for local files and ssh:// paths without opening a connection.
   */
  canViewFile(
    filePath: string,
    modelName?: string
  ): Promise<{
    viewable: boolean;
    /** Which viewer to open: 'image', 'text', or '' when not viewable. */
    kind?: 'image' | 'text' | '';
    reason: string;
  }>;
  /**
   * Read an image as base64 plus its MIME type so the 'View' dialog can build a
   * data: URI. Local files are read from disk; ssh:// paths are fetched over
   * SFTP by main.
   */
  readImageFile(
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; base64?: string; mimeType?: string; error?: string; }>;
  /**
   * Create an EMPTY file (New File button). An existing file is never
   * truncated: the clash comes back as an error instead. Remote (ssh://)
   * targets are created over the cached SSH/SFTP connection in main.
   */
  createFile(
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; }>;
  /** Create a single folder (New Folder button); an existing one is refused. */
  createFolder(
    dirPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; }>;
  /**
   * Copy a FILE (Copy File button). Folders are refused and an existing
   * destination is never overwritten. Remote copies ride the cached SSH/SFTP
   * connection in main.
   */
  copyFile(
    srcPath: string,
    destPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; }>;
  /**
   * Copy a file OR a folder, recursively, for the Paste button. Accepts folders
   * and every world combination (local -> local, remote -> remote on the same
   * server, local -> remote, remote -> local). An existing destination is never
   * overwritten: the entry lands under the next free name ('name copy', 'name
   * copy 2', ...) and the final path comes back in `path`.
   */
  copyEntry?(
    srcPath: string,
    destPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; path?: string; }>;
  /**
   * Rename (MOVE) an entry in place: `destPath` is the entry's full NEW path,
   * normally the same directory under a different name. An existing destination
   * is never overwritten (the clash comes back as an error) and remote (ssh://)
   * paths ride the cached SSH/SFTP connection in main. When the bridge does not
   * offer this channel the Rename button falls back to copyEntry + deleteEntry,
   * which renames an entry in BOTH worlds as well.
   */
  renameEntry?(
    srcPath: string,
    destPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; path?: string; }>;
  /**
   * Local files currently on the OPERATING SYSTEM clipboard. Used by Paste so a
   * file copied in Explorer/Finder can be pasted into the listing. Remote paths
   * are never reported (they have no OS representation).
   */
  getClipboardFiles?(): Promise<{ ok: boolean; files: string[]; error?: string; }>;
  /**
   * Put LOCAL files on the OPERATING SYSTEM clipboard so Copy can be pasted into
   * another application. Remote paths are refused by the main process.
   */
  setClipboardFiles?(paths: string[]): Promise<{ ok: boolean; error?: string; }>;
  /** Delete a file, or a folder together with its content (Delete button). */
  deleteEntry(
    targetPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; }>;
  /**
   * MOVE an entry INTO a destination DIRECTORY (drag-and-drop). The entry keeps
   * its own name; dropping it back where it came from is a successful no-op.
   * Both paths must live in the same world (local -> local, or remote -> remote
   * on the same server) and an existing destination name is refused. Main renames
   * with fs locally and over the cached SSH/SFTP connection for ssh:// paths.
   */
  moveEntry?(
    srcPath: string,
    destDirPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; path?: string; }>;
}

interface AxleWithFiles {
  axle?: Partial<FilesBridge>;
}

// ---- Module state (single instance inside its dock tab) ----
let bodyEl: HTMLElement | null = null;

/**
 * The shared searchable path box mounted in the path row (src/pathBox.ts),
 * in its EDITABLE-PATH variant: the box IS the directory field, and its in-box
 * magnifier turns that same field into a file search.
 */
let pathBox: PathBoxHandle | null = null;

/**
 * The raw <input> of that box, resolved from its root. Kept as a separate
 * handle because the path row still needs the element itself (invalid flash,
 * value sync) and the box's root is the control, not the field.
 */
let pathInputEl: HTMLInputElement | null = null;

/** The model whose working directory this view reflects (set by renderer). */
let currentModelName: string | null = null;

/** Change-dir handler registered by the renderer; invoked by the '...' button. */
let changeDirHandler: (() => void) | null = null;

/**
 * Typed-path handler registered by the renderer; invoked by the editable path
 * box. It verifies the path and applies it to the active model, resolving true
 * on success (so this view keeps the typed value) or false on failure (so the
 * box reverts to the last shown directory).
 */
let setDirHandler: ((path: string) => Promise<boolean>) | null = null;

/**
 * 'Insert into chat' handler registered by the renderer; invoked when the user
 * DOUBLE-CLICKS a file row so its name is copied into the active model's chat
 * box. When no handler is registered, double-clicking a file is a no-op.
 */
let insertToChatHandler: ((fileName: string) => void) | null = null;

/** The resolved local root path currently shown (local dirs only). */
let rootPath = '';

/** The remote server name whose directories are shown (remote dirs only). */
let remoteServerName = '';

/** The exact text currently shown in the path box (local or ssh:// form). */
let displayedPath = '';

/** Guard so concurrent refreshes do not race their DOM writes. */
let loadToken = 0;

// ---- File selection (single-click highlighting) ----
//
// A FILE row highlights its name when SINGLE-CLICKED (a folder row keeps its
// own expand/collapse click). Exactly one file row is selected at a time, and
// the choice is remembered by a stable key (directory + separator + name) so
// it survives the directory re-renders triggered by filesystem-change events.

/** Stable key of the currently selected row (null when none). */
let selectedFileKey: string | null = null;

/** The DOM row currently carrying the 'selected' class (for fast clearing). */
let selectedRowEl: HTMLElement | null = null;

/**
 * Selection key of a row that must be scrolled into view once the repaint that
 * rebuilds it has finished, or null when no scroll is pending.
 *
 * Armed by highlightFile() when a file was just created and consumed by
 * restoreSelectedRow(): only there is the rebuilt row known to be in the DOM.
 */
let pendingScrollKey: string | null = null;

/** Build the stable selection key for an entry inside a directory. */
function fileKey(dir: string, name: string): string {
  return normalizeDirPath(dir) + '\u0000' + name;
}

/**
 * The entry currently selected in the listing. Files and folders can both be
 * selected; `type` gates the toolbar actions, because Copy File only applies to
 * files while Delete applies to either kind.
 */
interface SelectedEntry {
  /** The directory the entry lives in (as handed to the listing bridge). */
  dir: string;
  /** The entry's own name, without any path part. */
  name: string;
  /** Entry kind, used to enable/disable the toolbar actions. */
  type: 'file' | 'folder';
  /** True when the entry lives on a remote (ssh://) server. */
  remote: boolean;
  /** Remote server name (remote entries only). */
  server?: string;
  /** Full bridge path: an absolute local path, or an 'ssh://<server>/...' URL. */
  path: string;
}

/** The currently selected entry, or null when nothing is selected. */
let selectedEntry: SelectedEntry | null = null;

/** Kind of the listing currently shown (null until the first load). */
let currentKind: 'local' | 'remote' | null = null;

/** The remote directory currently listed (empty for local listings). */
let currentRemoteDir = '';

/**
 * What the Copy button captured, or null when nothing has been copied yet. The
 * entry's OWN path (not just its name) is kept, so the source can live in a
 * different directory or on a different server from the paste target. Copy and
 * Paste are entirely in-memory: nothing is written until Paste is pressed.
 */
let clipboardEntry: {
  /** The entry's own name, used to derive the pasted name. */
  name: string;
  /** Entry kind; both files and folders can be copied. */
  type: 'file' | 'folder';
  /** True when the source lives on a remote (ssh://) server. */
  remote: boolean;
  /** Remote server name (remote sources only). */
  server?: string;
  /** Full source path: an absolute local path or an 'ssh://<server>/...' URL. */
  path: string;
} | null = null;

/**
 * The entry the user CUT (Ctrl/Cmd+X), or null when nothing is pending a move.
 *
 * A cut is NOT a clipboard copy: nothing is transported, the entry simply stays
 * where it is and the NEXT Paste MOVES it (axle:moveEntry) into the directory
 * the paste targets, exactly like a drag-and-drop. It is kept apart from
 * clipboardEntry so Cut and Copy never overwrite each other silently, and
 * updateActionButtons() can enable Paste for either source.
 *
 * The pending cut is consumed by the move itself and dropped when the same
 * entry is copied, deleted or renamed, or when the gesture is cancelled with
 * Escape, so a stale entry can never be moved by surprise.
 */
let cutEntry: {
  /** The entry's own name, used to name the pasted child. */
  name: string;
  /** Entry kind; both files and folders can be cut. */
  type: 'file' | 'folder';
  /** Full source path: an absolute local path or an 'ssh://<server>/...' URL. */
  path: string;
} | null = null;

/** True when `entry` is the entry a pending cut would MOVE. */
function isCutEntry(entry: SelectedEntry): boolean {
  return Boolean(cutEntry && cutEntry.path === entry.path);
}

/**
 * Paint (or un-paint) the '.cut' dimming on `row` for `entry`.
 *
 * The marker is re-applied on every repaint - markSelected() and
 * restoreSelectedRow() both call it - so a poll-driven re-render can never make
 * the pending cut look like an ordinary selection.
 */
function applyCutMarker(row: HTMLElement, entry: SelectedEntry): void {
  if (isCutEntry(entry)) {
    row.classList.add('cut');
  } else {
    row.classList.remove('cut');
  }
}

/**
 * Drop the pending cut: the dimmed row returns to normal and the toolbar is
 * re-evaluated, so Paste stops advertising a move that can no longer happen.
 * Idempotent, so it is safe to call defensively from every path that invalidates
 * a cut (copy, delete, rename, Escape).
 */
function clearCutState(): void {
  const had = Boolean(cutEntry);
  cutEntry = null;
  // The listing is live DOM: a single query removes the dimming from whichever
  // row carries it, even when a poll repaint rebuilt that row meanwhile.
  if (bodyEl) {
    for (const el of Array.from(bodyEl.querySelectorAll('.files-item.cut'))) {
      el.classList.remove('cut');
    }
  }
  if (had) {
    updateActionButtons();
  }
}

/**
 * How many LOCAL files the OPERATING SYSTEM clipboard currently holds. Cached so
 * the Paste button can be enabled/disabled synchronously: reading the OS
 * clipboard is asynchronous, and the toolbar is repainted on every selection.
 * Refreshed by probeClipboardCount() when the view is built, when the window
 * regains focus (the user may have copied something in another application) and
 * after a copy or paste.
 */
let systemClipboardCount = 0;

/** Focus listener that re-probes the OS clipboard (removed on dispose). */
let clipboardFocusHandler: (() => void) | null = null;

/**
 * Refresh the cached count of LOCAL files on the OS clipboard and repaint the
 * toolbar, since Paste may become available (or unavailable) as a result.
 */
async function probeClipboardCount(): Promise<void> {
  const axle = getAxle();
  if (!axle || typeof axle.getClipboardFiles !== 'function') {
    systemClipboardCount = 0;
    updateActionButtons();
    return;
  }
  try {
    const result = await axle.getClipboardFiles();
    systemClipboardCount = result && result.ok && Array.isArray(result.files) ? result.files.length : 0;
  } catch {
    systemClipboardCount = 0;
  }
  updateActionButtons();
}

/** The toolbar buttons that act on the listing/selection (set on build). */
let actionButtons: {
  newFile: HTMLButtonElement;
  newFolder: HTMLButtonElement;
  copyFile: HTMLButtonElement;
  paste: HTMLButtonElement;
  rename: HTMLButtonElement;
  deleteEntry: HTMLButtonElement;
} | null = null;

// ---- Row action strip (copy path / view / edit on the highlighted row) ----
//
// The highlighted row carries its own small toolbar at its right edge, so the
// three actions are one click away instead of hidden behind a right-click menu.
// They left-to-right are: copy the item's path into the chat box, view the file
// and edit the file (the last one only when the file is editable).

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Build a small stroke icon from path data, matching the viewer headers.
 *
 * This is the SAME convention the file editor, the image viewer, the path box
 * and the view space use (see src/pathBox.ts): a 16x16 viewBox drawn at 14x14,
 * no fill, `currentColor` stroke at 1.5 with round caps and joins. Copying it
 * here keeps the row buttons visually identical to every other icon button in
 * the application, and lets the CSS colour them through `color`.
 */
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

/** Copy glyph: the back sheet and the front sheet of a stacked page pair. */
const ICON_ACTION_COPY = [
  'M5.5 5.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
  'M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1'
];

/** View glyph: an open eye with its pupil. Defined in src/icons.ts, because the
 * git view's changed-file row draws the very same button. */
const ICON_ACTION_VIEW = VIEW_ICON_PATHS;

/** Edit glyph: a pencil with its nib line. */
const ICON_ACTION_EDIT = [
  'M11.4 1.9l2.7 2.7-8.1 8.1-3.6.9.9-3.6 8.1-8.1z',
  'M9.6 3.7l2.7 2.7'
];

/**
 * Build one icon button for a row's action strip.
 *
 * The click is stopped from bubbling because the row's OWN click handler
 * selects (and, for a folder, expands) it: without the stop a button press
 * would also re-run that handler.
 */
function rowActionButton(title: string, paths: string[], onClick: () => void): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'files-row-action';
  btn.title = title;
  // Built as SVG ELEMENTS, not markup: buildIcon() produces the same stroke
  // icon the rest of the application uses, and its `currentColor` stroke lets
  // the CSS below colour it (grey at rest, accent on hover).
  btn.appendChild(buildIcon(paths));
  btn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

/**
 * Attach the action strip to a highlighted row.
 *
 * 'Copy path' is always offered: a LOCAL entry contributes its path RELATIVE TO
 * THE WORKING DIRECTORY (the form the agent resolves against its own cwd) and a
 * REMOTE entry contributes its own name, exactly as the old double-click did.
 * The text lands in the chat box AT THE CARET.
 *
 * 'View' and 'Edit' are decided by the MAIN process - the image whitelist and
 * the text/byte sniff both need fs - so they are requested together and the two
 * buttons are appended only when their verdict allows the action. Edit is
 * therefore absent for a binary file, which is what keeps a dead button off the
 * row.
 */
function buildRowActions(row: HTMLElement, entry: SelectedEntry): void {
  // IDEMPOTENT: clicking the ALREADY highlighted row selects it again, and a
  // second strip would be appended on top of the first. The buttons then stack
  // up under the pointer, so every further click landed on a fresh button and
  // reopened the viewer - the repeated-image bug. Dropping the previous strip
  // first keeps exactly one strip per row, so each click hits one button once.
  const previous = row.querySelector(':scope > .files-row-actions');
  if (previous) {
    previous.remove();
  }

  const strip = document.createElement('span');
  strip.className = 'files-row-actions';

  strip.appendChild(
    rowActionButton('Copy this path into the chat box', ICON_ACTION_COPY, () => {
      if (!insertToChatHandler) {
        return;
      }
      insertToChatHandler(entry.remote ? entry.name : relativeToRoot(entry.dir, entry.name));
    })
  );

  row.appendChild(strip);

  const axle = getAxle();
  if (!axle) {
    return;
  }
  const modelName = currentModelName ?? undefined;
  const viewCheck =
    typeof axle.canViewFile === 'function'
      ? axle.canViewFile(entry.path, modelName)
      : Promise.resolve({ viewable: false, kind: '' as const, reason: '' });
  const editCheck =
    typeof axle.canEditFile === 'function'
      ? axle.canEditFile(entry.path, modelName)
      : Promise.resolve({ editable: false, reason: '' });

  void Promise.all([viewCheck, editCheck])
    .then(([preview, verdict]) => {
      // The highlight may have moved on while the verdicts were in flight; in
      // that case this strip is already detached and nothing is appended.
      if (selectedRowEl !== row) {
        return;
      }
      const viewKind = (preview && preview.kind) || '';
      // View is offered only where a preview makes sense: IMAGES (main reports
      // raster images and svg as kind 'image'), html/htm pages and markdown
      // documents. Plain code/text files (kind 'text') get no View button -
      // their single row action is Edit. Binaries come back not viewable and
      // not editable, so they keep only the copy-path button as before.
      const viewAllowed =
        Boolean(preview && preview.viewable) &&
        (viewKind === 'image' ||
          isHtmlFilePath(entry.path) ||
          isMarkdownFilePath(entry.path));
      if (viewAllowed) {
        strip.appendChild(
          rowActionButton('View ' + entry.name, ICON_ACTION_VIEW, () => {
            void startViewFile(entry.path, entry.name, true, viewKind);
          })
        );
      }
      if (verdict && verdict.editable) {
        strip.appendChild(
          rowActionButton('Open ' + entry.name + ' in the editor', ICON_ACTION_EDIT, () => {
            void startEditFile(entry.path, entry.name, true, entry.remote);
          })
        );
      }
    })
    .catch(() => {
      // A failed verdict simply means no View/Edit button: the row keeps the
      // copy action, and the failure is already reported by the bridge.
    });
}

/**
 * Re-apply the highlight - and its action strip - to a row that a poll-driven
 * re-render just rebuilt, when that row is the selected one.
 */
function restoreSelectedRow(row: HTMLElement, key: string, entry: SelectedEntry): boolean {
  if (selectedFileKey !== key) {
    return false;
  }
  selectedRowEl = row;
  // The caller that armed the selection may have known only the PATH (see
  // highlightFile), so the row's own description of the entry wins: it is the
  // one that knows whether the entry is a file or a folder and whether it is
  // remote. Both describe the same entry, so nothing is lost.
  selectedEntry = entry;
  row.classList.add('selected');
  // A pending cut must survive the repaint too, otherwise the dimming would
  // vanish on the next poll tick while Paste still intends to move the entry.
  applyCutMarker(row, entry);
  buildRowActions(row, entry);
  // A highlight armed before the repaint scrolls its freshly built row into
  // view HERE, because only now is the row part of the rendered tree.
  if (pendingScrollKey === key) {
    pendingScrollKey = null;
    scrollRowIntoView(row);
  }
  return true;
}

/**
 * Scroll `row` to the MIDDLE of the listing's viewport.
 *
 * Centering (instead of block: 'nearest') is what keeps the highlighted entry
 * visible in a long listing: 'nearest' parks the row against the edge of the
 * scroll box, where it is easy to miss and can be clipped by the dock. A row
 * can be nested inside the .files-children of its expanded folders, so the
 * position is measured with rects rather than offsetTop.
 */
function scrollRowIntoView(row: HTMLElement): void {
  const scroller =
    (row.closest('.files-card-list') as HTMLElement | null) || bodyEl || null;
  if (scroller) {
    const box = scroller.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (box.height > 0 && rect.height > 0) {
      // Scroll so the row's middle lands on the box's middle. A row that is
      // already centered yields a delta of 0 and the list does not jump.
      const delta = rect.top - box.top - (box.height - rect.height) / 2;
      scroller.scrollTop = Math.max(0, Math.round(scroller.scrollTop + delta));
      return;
    }
  }
  // Fallback when the container cannot be measured (detached row, old engine).
  if (typeof row.scrollIntoView !== 'function') {
    return;
  }
  try {
    row.scrollIntoView({ block: 'center', inline: 'nearest' });
  } catch {
    row.scrollIntoView();
  }
}

/**
 * Select `row` (which highlights its name via the .selected class in
 * workingDir.css), remember the entry it represents, give it the action strip
 * (copy path / view / edit) and refresh the toolbar. Clearing the highlight
 * from the previously selected row - together with its strip - keeps exactly
 * ONE name highlighted and one set of row actions on screen.
 */
function markSelected(row: HTMLElement, key: string, entry: SelectedEntry): void {
  if (selectedRowEl && selectedRowEl !== row) {
    selectedRowEl.classList.remove('selected');
    const stale = selectedRowEl.querySelector(':scope > .files-row-actions');
    if (stale) {
      stale.remove();
    }
  }
  selectedFileKey = key;
  selectedRowEl = row;
  selectedEntry = entry;
  row.classList.add('selected');
  // Keep the pending-cut dimming correct when the SELECTION moves: a row that is
  // not the cut entry loses the marker, and the cut row shows it again when the
  // user re-selects it.
  applyCutMarker(row, entry);
  buildRowActions(row, entry);
  updateActionButtons();
}

/**
 * Enable/disable the toolbar actions for what is shown and selected:
 * New File / New Folder need an open directory (they create inside it),
 * Copy needs any selected entry (files AND folders are copyable), Paste needs
 * something already copied plus a destination directory to paste into, and
 * Rename / Delete need any selected entry.
 */
function updateActionButtons(): void {
  if (!actionButtons) return;
  const hasDir = currentKind === 'remote' ? Boolean(currentRemoteDir) : Boolean(rootPath);
  const entry = selectedEntry;
  actionButtons.newFile.disabled = !hasDir;
  actionButtons.newFolder.disabled = !hasDir;
  actionButtons.copyFile.disabled = !(hasDir && entry);
  // Paste has something to do when a CUT is pending, either clipboard is
  // populated, or the OS clipboard holds local files. The in-memory entry covers
  // REMOTE sources (which cannot ride the OS clipboard); the OS clipboard is only
  // consulted while a LOCAL directory is shown, because that is the only place
  // its local paths can be written to. A pending cut is checked FIRST because
  // Paste then MOVES the entry instead of copying it.
  const localListing = currentKind !== 'remote';
  const hasPasteSource =
    Boolean(cutEntry) ||
    Boolean(clipboardEntry) ||
    (localListing && systemClipboardCount > 0);
  actionButtons.paste.disabled = !(hasDir && hasPasteSource);
  // Renaming acts on the selected entry in the directory it already lives in,
  // so it needs a selection exactly like Delete does.
  actionButtons.rename.disabled = !(hasDir && entry);
  actionButtons.deleteEntry.disabled = !(hasDir && entry);
}

/**
 * The directory new entries are created in: the listed remote directory, or the
 * local root. Both are empty before the first successful load.
 */
function newEntryDir(): string {
  return currentKind === 'remote' ? currentRemoteDir : rootPath;
}

/**
 * Where a create/paste action lands: the HIGHLIGHTED folder when a folder row is
 * selected, the CONTAINING folder of the HIGHLIGHTED file when a file row is
 * selected, and otherwise the directory on screen (the remote directory
 * currently listed, or the local root).
 *
 * A highlighted row always belongs to the listing on screen (clearDirTracking
 * drops the selection whenever the listing reloads), so `remote` here always
 * agrees with the world the panel is showing.
 */
function targetLocation(): { dir: string; remote: boolean; server: string } | null {
  const entry = selectedEntry;
  if (entry && entry.type === 'folder') {
    // A row's path is its PARENT directory plus its own name, so the folder the
    // entry represents is the two joined together again.
    return {
      dir: entry.remote
        ? joinRemotePath(entry.dir, entry.name)
        : joinPath(entry.dir, entry.name),
      remote: entry.remote,
      server: entry.remote ? entry.server || remoteServerName : ''
    };
  }

  // A FILE: create in the directory that HOLDS it. entry.dir is already in the
  // form the bridge expects (an absolute local path, or a remote path without
  // the ssh:// prefix), so nothing is joined on - only the file's own name must
  // not become part of the destination.
  if (entry) {
    if (!entry.dir) return null;
    return {
      dir: entry.dir,
      remote: entry.remote,
      server: entry.remote ? entry.server || remoteServerName : ''
    };
  }

  const dir = newEntryDir();
  if (!dir) return null;
  return { dir, remote: currentKind === 'remote', server: remoteServerName };
}

/** Destination handed to the image / chat-log 'Save' buttons. */
export interface FilesSaveTarget {
  /** Local folder (absolute path) or remote folder (no ssh:// prefix). */
  path: string;
  /** True when the folder lives on an ssh:// server. */
  remote: boolean;
  /** Remote server name (remote targets only). */
  server?: string;
}

/**
 * The FOLDER a Save button should write into, derived from the highlight in the
 * listing; null when nothing is highlighted, which keeps the image and chat-log
 * 'Save' buttons writing into the working directory exactly as before.
 *
 * A highlighted FOLDER means 'save into it'. A highlighted FILE means the same
 * thing about its neighbourhood: the file is already in the folder the user is
 * pointing at, so saving there is what they asked for - requiring a folder row
 * to be selected separately made the button quietly ignore a highlighted file
 * and fall back to the working directory instead.
 *
 * The highlight is resolved when a Save button is CLICKED, so no subscription or
 * change notification is needed between this view and its callers.
 */
export function getFilesHighlightedFolder(): FilesSaveTarget | null {
  const entry = selectedEntry;
  if (!entry) return null;

  if (entry.type === 'folder') {
    return {
      path: entry.remote
        ? joinRemotePath(entry.dir, entry.name)
        : joinPath(entry.dir, entry.name),
      remote: entry.remote,
      server: entry.remote ? entry.server || remoteServerName : undefined
    };
  }

  // A FILE: its containing directory is `entry.dir`, already in the form the
  // folder branch produces (an absolute local path, or a remote path without
  // the ssh:// prefix). Nothing to join - the file's own name is what must NOT
  // become the destination.
  if (!entry.dir) return null;
  return {
    path: entry.dir,
    remote: entry.remote,
    server: entry.remote ? entry.server || remoteServerName : undefined
  };
}

// NOTE: naming a copy ('name copy', 'name copy 2', ...) is decided by the MAIN
// process when Paste runs (see uniqueEntryName in main.ts), because only main
// can probe a REMOTE destination for a free name. The renderer therefore sends
// the clipboard entry's plain name as the destination and lets main pick the
// final one.

/**
 * Ask the user for a single entry name using an inline modal.
 *
 * window.prompt() does not exist in Electron's renderer. The dialog is hosted
 * by the context-menu panel (.files-ctxmenu) and reuses the EXACT name editor
 * the chat-image 'Save' button opens (styles.css):
 *
 *   .chat-image-save-editor   container (anchored to an image there, so its
 *                             positioning is neutralised inline here)
 *   .chat-image-save-name     the file-name input
 *   .chat-image-save-actions  non-wrapping row with the two buttons
 *   .chat-image-save-confirm  '\u2713' confirms (also Enter)
 *   .chat-image-save-cancel   '\u2715' cancels (also Escape)
 *   .chat-image-save-error    message line, hidden while empty
 *
 * Reusing those classes rather than inventing new ones keeps New File / New
 * Folder, the image Save and the chat-log Save visually identical.
 *
 * Resolves with the trimmed name, or null when the user cancels.
 */
function askForName(title: string, initial: string, okLabel: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    if (!cardEl) {
      resolve(null);
      return;
    }
    // Only one popup may be open at a time (also closes an open context menu).
    closeFileContextMenu();

    const panel = document.createElement('div');
    panel.className = 'files-ctxmenu';
    panel.style.padding = '4px';
    panel.style.display = 'flex';
    panel.style.flexDirection = 'column';
    panel.style.gap = '4px';
    panel.style.width = '250px';

    const caption = document.createElement('div');
    caption.textContent = title;
    panel.appendChild(caption);

    // The name box and the two action buttons reuse the EXACT markup and
    // styles of the chat-image 'Save' name editor (.chat-image-save-editor,
    // -name, -actions, -confirm, -cancel, -error in styles.css), so this dialog
    // now looks and behaves exactly like the image / chat-log Save dialogs:
    // a name box with a '\u2713' confirm and a '\u2715' cancel beside it.
    const editor = document.createElement('div');
    editor.className = 'chat-image-save-editor';
    // The shared rule anchors the editor to the top-right corner of an IMAGE;
    // inside this panel it is an ordinary block, so that is overridden here.
    editor.style.position = 'static';
    editor.style.width = '100%';
    editor.style.maxWidth = '100%';
    editor.style.boxShadow = 'none';

    const field = document.createElement('input');
    field.type = 'text';
    field.className = 'chat-image-save-name';
    field.value = initial;
    field.spellcheck = false;
    field.autocomplete = 'off';
    field.title = title;
    editor.appendChild(field);

    // A NON-wrapping row holds the two buttons, so they always render on one
    // line beside the input (same layout as the image editor).
    const row = document.createElement('div');
    row.className = 'chat-image-save-actions';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'chat-image-save-confirm';
    okBtn.textContent = '\u2713';
    okBtn.title = okLabel + ' (Enter)';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'chat-image-save-cancel';
    cancelBtn.textContent = '\u2715';
    cancelBtn.title = 'Cancel (Escape)';

    row.appendChild(okBtn);
    row.appendChild(cancelBtn);
    editor.appendChild(row);

    // Error line: empty by default, so .chat-image-save-error:empty hides it.
    const errorLine = document.createElement('div');
    errorLine.className = 'chat-image-save-error';
    editor.appendChild(errorLine);

    panel.appendChild(editor);

    cardEl.appendChild(panel);

    const detachers: Array<() => void> = [];
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      for (const off of detachers) {
        try {
          off();
        } catch {
          // The listener was already removed; nothing to do.
        }
      }
      panel.remove();
      resolve(value);
    };

    /**
     * Confirm the typed name. An EMPTY box is reported on the shared error line
     * (exactly like the image Save editor) instead of resolving null, so the
     * dialog stays open until the user types something or cancels.
     */
    const submit = (): void => {
      const value = field.value.trim();
      if (!value) {
        errorLine.textContent = 'Please enter a file name.';
        field.focus();
        try {
          field.select();
        } catch {
          // Selection is best-effort (older engines).
        }
        return;
      }
      errorLine.textContent = '';
      finish(value);
    };

    detachers.push(
      onCtx(
        document,
        'mousedown',
        (e: Event) => {
          if (!panel.contains(e.target as Node)) finish(null);
        },
        true
      )
    );
    detachers.push(
      onCtx(
        window,
        'keydown',
        (e: Event) => {
          const key = (e as KeyboardEvent).key;
          if (key === 'Escape') {
            e.preventDefault();
            finish(null);
          } else if (key === 'Enter') {
            e.preventDefault();
            submit();
          }
        },
        true
      )
    );

    okBtn.addEventListener('click', () => submit());
    cancelBtn.addEventListener('click', () => finish(null));

    // Place the dialog near the top of the card, horizontally centred.
    const rect = cardEl.getBoundingClientRect();
    panel.style.left = Math.max(4, Math.round(rect.width / 2 - 125)) + 'px';
    panel.style.top = '40px';

    field.focus();
    field.select();
  });
}

/** True when the typed name is a bare entry name (no path part). */
function isPlainName(name: string): boolean {
  if (!name || name === '.' || name === '..') return false;
  return name.indexOf('/') < 0 && name.indexOf('\\') < 0;
}

/**
 * Create a file or folder inside the shown directory, then reload the listing.
 *
 * The name is validated here as well as in main, so a typed separator can never
 * move the creation target out of the directory that is on screen.
 */
async function createEntry(kind: 'file' | 'folder'): Promise<void> {
  const axle = getAxle();
  if (!axle) {
    window.alert('Creating entries is unavailable: the application bridge is not ready.');
    return;
  }
  const canCreate = kind === 'file' ? axle.createFile : axle.createFolder;
  if (typeof canCreate !== 'function') {
    window.alert('Creating entries is unavailable: the application bridge is not ready.');
    return;
  }

  // A highlighted folder is the target; otherwise the directory on screen is.
  const location = targetLocation();
  if (!location) {
    window.alert('No directory is open.');
    return;
  }
  const dir = location.dir;

  const name = await askForName(
    kind === 'file' ? 'New File:' : 'New Folder:',
    '',
    'Create'
  );
  if (!name) return;
  if (!isPlainName(name)) {
    window.alert('Please enter a plain name, without a directory part.');
    return;
  }

  // Remote paths need the ssh:// prefix main parses; local ones are plain paths.
  // The server comes from the resolved location, so creating inside a HIGHLIGHTED
  // folder addresses the right host even when the panel shows another server.
  const target = location.remote
    ? 'ssh://' + location.server + joinRemotePath(dir, name)
    : joinPath(dir, name);
  const modelName = currentModelName ?? undefined;

  try {
    const result = await canCreate(target, modelName);
    if (!result || !result.ok) {
      window.alert((result && result.error) || 'Unable to create the entry.');
      return;
    }
    // Keep the tree expanded and open the folder the entry was created in, so
    // the new row is visible immediately instead of hiding behind collapsed
    // parents (refreshFiles would reset the tracking and collapse everything).
    ensureExpanded(location);
    await refreshListingInPlace();
    // Select and scroll to the entry that was just created, so the user sees
    // WHERE it landed instead of having to hunt for it in the listing.
    void highlightFile(target);
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Copy the selected entry so Paste can create it elsewhere.
 *
 * A LOCAL entry is published to the OPERATING SYSTEM clipboard instead of being
 * remembered here, so it can also be pasted in Explorer/Finder and survives an
 * app restart; the in-memory entry is then CLEARED so exactly one clipboard
 * holds the data and Paste never re-uses a stale duplicate. A REMOTE entry has
 * no OS representation, so it is the other way round: the in-memory entry is
 * kept (and the OS-side count reset so Paste is driven by it alone).
 */
async function copySelectedEntry(): Promise<void> {
  const entry = selectedEntry;
  if (!entry) return;

  // A COPY supersedes a pending CUT: the two gestures are alternatives, and
  // leaving the cut armed would make the next Paste MOVE a file the user had
  // since decided to copy instead.
  clearCutState();

  const axle = getAxle();
  const canUseSystemClipboard = typeof axle?.setClipboardFiles === 'function';

  if (!entry.remote && canUseSystemClipboard) {
    try {
      const result = await axle.setClipboardFiles!([entry.path]);
      if (!result || !result.ok) {
        window.alert((result && result.error) || 'Unable to copy the entry to the system clipboard.');
        return;
      }
      // The OS clipboard is now the single source of truth for this copy.
      clipboardEntry = null;
      systemClipboardCount = 1;
      updateActionButtons();
      return;
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e));
      return;
    }
  }

  // REMOTE entries (or a bridge without OS-clipboard support) stay in memory.
  clipboardEntry = {
    name: entry.name,
    type: entry.type,
    remote: entry.remote,
    server: entry.server,
    path: entry.path
  };
  systemClipboardCount = 0;
  // Paste becomes available as soon as something is on the clipboard.
  updateActionButtons();
}

/**
 * Arm a MOVE of the selected entry (Ctrl/Cmd+X, and the Cut item).
 *
 * Cut is the third clipboard gesture: nothing is transported when the key is
 * pressed, the entry simply stays where it is and the NEXT Paste MOVES it into
 * the targeted directory through axle:moveEntry - the very channel a drag-and-drop
 * uses, so the gesture works for LOCAL and REMOTE entries alike.
 *
 * Cut and Copy are ALTERNATIVES: arming a cut drops the in-memory copy so Paste
 * can never be ambiguous about which of the two it should act on. The OPERATING
 * SYSTEM clipboard is left alone (it genuinely still holds those files) but a
 * pending cut takes precedence in Paste while it is armed.
 */
async function cutSelectedEntry(): Promise<void> {
  const entry = selectedEntry;
  if (!entry) return;

  // One gesture at a time: an armed cut replaces a remembered copy.
  clipboardEntry = null;
  cutEntry = {
    name: entry.name,
    type: entry.type,
    path: entry.path
  };

  // Dim the row immediately; a poll-driven repaint re-applies it.
  if (selectedRowEl) {
    applyCutMarker(selectedRowEl, entry);
  }
  updateActionButtons();
}

/**
 * MOVE the pending cut entry INTO the target directory (Paste after a Cut).
 *
 * This is the same operation as a drag-and-drop - the entry keeps its own name,
 * both ends must live in the same world, and an existing destination name is
 * refused by main - so the renderer only builds the destination path.
 *
 * The cut is CONSUMED only when the move succeeds: a refusal (destination taken,
 * cross-server move, folder dropped inside itself) leaves the cut armed so the
 * user can retarget with another Paste instead of having to press Ctrl+X again.
 */
async function pasteCutEntry(
  clip: { name: string; type: 'file' | 'folder'; path: string },
  location: { dir: string; remote: boolean; server: string },
  axle: Partial<FilesBridge>
): Promise<void> {
  if (typeof axle.moveEntry !== 'function') {
    window.alert('Moving entries is unavailable: the application bridge is not ready.');
    return;
  }

  // The destination is a DIRECTORY - the entry keeps its own name - and remote
  // targets need the ssh:// prefix main parses.
  const destDir = location.remote ? 'ssh://' + location.server + location.dir : location.dir;
  const modelName = currentModelName ?? undefined;

  let result: { ok: boolean; error?: string; path?: string };
  try {
    result = await axle.moveEntry(clip.path, destDir, modelName);
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e));
    return;
  }

  if (!result || !result.ok) {
    // Keep the cut armed: the user can paste again somewhere else.
    window.alert((result && result.error) || 'Unable to move the entry.');
    return;
  }

  // The move happened: the pending cut is spent.
  clearCutState();

  // A moved FOLDER must be forgotten under its OLD path, or the poll loop would
  // keep listing a directory that no longer exists there.
  if (clip.type === 'folder') {
    if (clip.path.indexOf('ssh://') === 0) {
      const withoutScheme = clip.path.slice('ssh://'.length);
      const cut = withoutScheme.indexOf('/');
      const server = cut === -1 ? withoutScheme : withoutScheme.slice(0, cut);
      const dir = cut === -1 ? '/' : withoutScheme.slice(cut);
      forgetSubtree(dirKey('remote', dir, server));
    } else {
      forgetSubtree(dirKey('local', clip.path));
    }
  }

  // Reveal the DESTINATION (opening it when it was collapsed) and repaint in
  // place, so the entry is visible where it arrived rather than only at its old
  // location - the same trick Paste and drag-and-drop use.
  ensureExpanded(location);
  await refreshListingInPlace();
  // A move keeps the entry's own name, so the arrived path is known here:
  // select the row so the user sees where the cut entry now lives.
  const arrivedPath = location.remote
    ? 'ssh://' + location.server + joinRemotePath(location.dir, clip.name)
    : joinPath(location.dir, clip.name);
  void highlightFile(arrivedPath);
}

/**
 * Create a copy of the clipboard entry inside the directory currently shown.
 *
 * The destination is just the clipboard entry's NAME inside that directory; the
 * main process refuses to overwrite, so an existing entry is stored under the
 * next free name ('name copy', 'name copy 2', ...). Because the clipboard keeps
 * the full source path, pasting works across directories, between a local
 * folder and a server, and for folders as well as files.
 */
/**
 * Copy the OS-clipboard paths into the target directory, one entry at a time.
 *
 * The existing copyEntry bridge does the work, so an existing destination is
 * never overwritten (main stores the copy under 'name copy', 'name copy 2', ...)
 * and folders are copied recursively. Paths that fail are collected so ONE error
 * lists everything that could not be pasted instead of interrupting the run.
 */
async function pastePathList(
  sources: string[],
  location: { dir: string; remote: boolean; server: string },
  axle: Partial<FilesBridge>
): Promise<void> {
  if (typeof axle.copyEntry !== 'function') return;
  const modelName = currentModelName ?? undefined;
  const failures: string[] = [];
  // Path of the entry that was pasted LAST, so the row it produced can be
  // selected once the listing has been repainted (empty when nothing landed).
  let lastPastedPath = '';

  for (const rawSource of sources) {
    // The pasted entry keeps its own name; main picks a free one on a clash.
    // The source is cleaned with the SAME rules main applies when it reads the
    // OS clipboard, so clipboard formatting can never leak into the new name:
    // NUL padding, surrounding quotes, a file:// prefix or a trailing
    // separator are stripped before the basename is taken. A candidate that
    // does not reduce to a real entry name is reported instead of creating a
    // wrongly named copy.
    const source =
      typeof rawSource === 'string'
        ? rawSource
            .replace(/\u0000+$/, '')
            .trim()
            .replace(/^"([\s\S]*)"$/, '$1')
            .trim()
            .replace(/^file:\/\/(?:localhost)?/i, '')
        : '';
    const name = source.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
    if (!name || name === '.' || name === '..' || /^[a-zA-Z]:$/.test(name)) {
      failures.push((source || String(rawSource)) + ': not a valid entry name');
      continue;
    }
    const dest = location.remote
      ? 'ssh://' + location.server + joinRemotePath(location.dir, name)
      : joinPath(location.dir, name);
    try {
      const result = await axle.copyEntry(source, dest, modelName);
      if (!result || !result.ok) {
        failures.push(name + ': ' + ((result && result.error) || 'copy failed'));
      } else {
        // Main picks a free name on a clash ('name copy 2', ...) and reports the
        // path it really wrote, so the highlight can land on THAT entry.
        const pastedPath = typeof result.path === 'string' && result.path ? result.path : dest;
        lastPastedPath = pastedPath;
      }
    } catch (e) {
      failures.push(name + ': ' + (e instanceof Error ? e.message : String(e)));
    }
  }

  if (failures.length) {
    window.alert('Some entries could not be pasted:\n\n' + failures.join('\n'));
  }
  // Refresh WITHOUT resetting the tracked directories (refreshFiles would
  // collapse every expanded folder), and make the destination itself expanded so
  // the pasted entry is on screen right away - even when that folder had never
  // been opened before.
  ensureExpanded(location);
  await refreshListingInPlace();
  // Select the entry that was pasted last, so the result of the Paste is
  // visible and highlighted instead of blending into the listing.
  if (lastPastedPath) {
    void highlightFile(lastPastedPath);
  }
}

async function pasteClipboard(): Promise<void> {
  const axle = getAxle();
  if (!axle) {
    window.alert('Pasting is unavailable: the application bridge is not ready.');
    return;
  }

  // A pending CUT wins over BOTH clipboards: Paste then MOVES the entry instead
  // of copying anything. The move rides axle:moveEntry, so the copyEntry guard
  // below must not stand in its way - hence this branch comes first.
  if (cutEntry) {
    const cutLocation = targetLocation();
    if (!cutLocation) {
      window.alert('No directory is open.');
      return;
    }
    await pasteCutEntry(cutEntry, cutLocation, axle);
    return;
  }

  if (typeof axle.copyEntry !== 'function') {
    window.alert('Pasting is unavailable: the application bridge is not ready.');
    return;
  }

  // A highlighted folder is the target; otherwise the directory on screen is.
  const location = targetLocation();
  if (!location) {
    window.alert('No directory is open.');
    return;
  }
  const dir = location.dir;

  // LOCAL targets prefer the OPERATING SYSTEM clipboard, so files copied in
  // Explorer/Finder (or by the Copy button, which publishes local entries there)
  // can be pasted in. When it holds no files the in-memory entry is used.
  if (!location.remote && typeof axle.getClipboardFiles === 'function') {
    let systemFiles: string[] = [];
    try {
      const clipboardState = await axle.getClipboardFiles();
      systemFiles = clipboardState && clipboardState.ok && Array.isArray(clipboardState.files)
        ? clipboardState.files
        : [];
    } catch {
      systemFiles = [];
    }
    if (systemFiles.length > 0) {
      await pastePathList(systemFiles, location, axle);
      await probeClipboardCount();
      return;
    }
  }

  // In-memory entry: the REMOTE source case, or an empty OS clipboard.
  const clip = clipboardEntry;
  if (!clip) {
    // Nothing to paste after all (the OS clipboard emptied between the probe and
    // the click): refresh the toolbar so the button reflects reality.
    await probeClipboardCount();
    return;
  }

  // Remote targets need the ssh:// prefix main parses; local ones are plain
  // paths. joinPath keeps the platform separator of the visible directory.
  const dest = location.remote
    ? 'ssh://' + location.server + joinRemotePath(dir, clip.name)
    : joinPath(dir, clip.name);
  const modelName = currentModelName ?? undefined;

  try {
    const result = await axle.copyEntry(clip.path, dest, modelName);
    if (!result || !result.ok) {
      window.alert((result && result.error) || 'Unable to paste the entry.');
      return;
    }
    // Same refresh as pastePathList: keep the tree expanded and open the folder
    // the entry was pasted into, without collapsing the rest of the listing.
    ensureExpanded(location);
    await refreshListingInPlace();
    // Select the entry the paste produced (main reports the final path, which
    // may carry a 'copy N' suffix), exactly like a paste from the OS clipboard.
    void highlightFile(typeof result.path === 'string' && result.path ? result.path : dest);
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Delete the selected file or folder, after an explicit confirmation. A folder
 * is deleted together with everything inside it, which is why the prompt spells
 * that out.
 */
async function deleteSelectedEntry(): Promise<void> {
  const entry = selectedEntry;
  if (!entry) return;

  const axle = getAxle();
  if (!axle || typeof axle.deleteEntry !== 'function') {
    window.alert('Deleting is unavailable: the application bridge is not ready.');
    return;
  }

  const what =
    entry.type === 'folder'
      ? 'the folder "' + entry.name + '" and everything inside it'
      : 'the file "' + entry.name + '"';
  if (!window.confirm('Delete ' + what + '?')) return;

  const modelName = currentModelName ?? undefined;

  try {
    const result = await axle.deleteEntry(entry.path, modelName);
    if (!result || !result.ok) {
      window.alert((result && result.error) || 'Unable to delete the entry.');
      return;
    }
    // The row is gone: drop the selection so the toolbar reflects reality.
    selectedEntry = null;
    selectedFileKey = null;
    selectedRowEl = null;
    // A deleted entry can no longer be moved: disarm a pending cut so Paste
    // never tries to move a path that does not exist any more.
    if (cutEntry && cutEntry.path === entry.path) {
      clearCutState();
    }
    updateActionButtons();
    // Re-list in place so the folders the user has opened stay open; the deleted
    // row simply disappears from its parent (refreshFiles would collapse the
    // whole tree by resetting the tracked directories).
    await refreshListingInPlace();
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Rename the selected file or folder (Rename button).
 *
 * The new name is asked for in the SAME inline modal New File / New Folder use,
 * pre-filled with the current name, and the entry is renamed INSIDE the
 * directory it was selected in - a rename never moves it elsewhere. Nothing is
 * overwritten: an existing destination stops the rename, so a typo can never
 * destroy a neighbour.
 *
 * LOCAL and REMOTE entries take the same route. A bridge-native renameEntry is
 * used when main offers one; otherwise the rename is emulated with the existing
 * copyEntry + deleteEntry pair (main copies files and folders recursively, and
 * over the cached SSH/SFTP connection for ssh:// paths), which is why the same
 * button works for both worlds without any new IPC channel. Because copyEntry
 * never overwrites, it reports a FREE name on a clash: a final name that differs
 * from the requested one therefore means the destination already existed, and
 * the stray copy is removed again instead of being left behind ('name copy').
 */
async function renameSelectedEntry(): Promise<void> {
  const entry = selectedEntry;
  if (!entry) return;

  const axle = getAxle();
  if (!axle) {
    window.alert('Renaming is unavailable: the application bridge is not ready.');
    return;
  }

  const newName = await askForName('Rename to:', entry.name, 'Rename');
  if (!newName || newName === entry.name) return;
  if (!isPlainName(newName)) {
    window.alert('Please enter a plain name, without a directory part.');
    return;
  }

  const modelName = currentModelName ?? undefined;
  const server = entry.server || remoteServerName;
  // The entry stays in its own directory: only the name part changes, and the
  // ssh:// prefix is added for REMOTE targets exactly like Paste does.
  const destPath = entry.remote
    ? 'ssh://' + server + joinRemotePath(entry.dir, newName)
    : joinPath(entry.dir, newName);

  const renameEntry = axle.renameEntry;
  const copyEntry = axle.copyEntry;
  const deleteEntry = axle.deleteEntry;

  try {
    if (typeof renameEntry === 'function') {
      // Preferred: a single move, decided entirely by main.
      const result = await renameEntry(entry.path, destPath, modelName);
      if (!result || !result.ok) {
        window.alert((result && result.error) || 'Unable to rename the entry.');
        return;
      }
    } else if (typeof copyEntry === 'function' && typeof deleteEntry === 'function') {
      // Fallback that covers LOCAL and REMOTE paths alike: copy under the new
      // name, then drop the original.
      const copied = await copyEntry(entry.path, destPath, modelName);
      if (!copied || !copied.ok) {
        window.alert((copied && copied.error) || 'Unable to rename the entry.');
        return;
      }
      // A name we did NOT ask for means the destination was already taken.
      const landedOn = copied.path || destPath;
      if (normalizeDirPath(landedOn) !== normalizeDirPath(destPath)) {
        const cleanup = await deleteEntry(landedOn, modelName);
        window.alert(
          cleanup && cleanup.ok
            ? 'An entry named "' + newName + '" already exists.'
            : 'An entry named "' + newName + '" already exists, and the copy made under "' +
              landedOn + '" could not be removed.'
        );
        return;
      }
      const removed = await deleteEntry(entry.path, modelName);
      if (!removed || !removed.ok) {
        window.alert(
          'The entry was copied to "' + newName + '" but the original could not be removed: ' +
            ((removed && removed.error) || 'unknown error')
        );
      }
    } else {
      window.alert('Renaming is unavailable: the application bridge is not ready.');
      return;
    }
  } catch (e) {
    window.alert(e instanceof Error ? e.message : String(e));
    return;
  }

  // A renamed FOLDER must be forgotten under its OLD path: the poll loop would
  // otherwise keep listing a directory that no longer exists.
  if (entry.type === 'folder') {
    forgetSubtree(
      entry.remote
        ? dirKey('remote', joinRemotePath(entry.dir, entry.name), server)
        : dirKey('local', joinPath(entry.dir, entry.name))
    );
  }

  // A pending CUT follows the rename: the armed move must keep pointing at the
  // entry's NEW path, or the next Paste would try to move the old path, which no
  // longer exists. The dimming is re-applied by the repaint below, because the
  // rebuilt selection now matches this path.
  if (cutEntry && cutEntry.path === entry.path) {
    cutEntry = { name: newName, type: entry.type, path: destPath };
  }

  // Keep the renamed entry selected: the repaint below re-applies the highlight
  // from this key, so the row the toolbar acts on is still the same entry.
  selectedFileKey = fileKey(entry.dir, newName);
  selectedRowEl = null;
  selectedEntry = {
    dir: entry.dir,
    name: newName,
    type: entry.type,
    remote: entry.remote,
    server: entry.server,
    path: destPath
  };
  // Refresh WITHOUT resetting the tracked directories, so every expanded folder
  // stays open and the renamed row shows up under its new name.
  await refreshListingInPlace();
}

// ---- File context menu (right-click -> 'View' / 'Edit') ----
//
// Right-clicking a FILE row selects it and opens a small popup with two items:
// 'View' (preview an image) and 'Edit' (open the text editor). Each item is
// enabled independently: 'View' needs a whitelisted image extension, 'Edit'
// needs a text file, so most files show one enabled and one disabled item.
// The menu is appended to the view's card (not to document.body) so it is
// positioned relative to the listing and is removed together with it. Only ONE
// menu exists at a time; every dismiss listener it installs is remembered and
// detached when it closes, so nothing leaks.

/** The '.files-card' element the listing is rendered into (set on build). */
let cardEl: HTMLElement | null = null;

/** The single open context menu, if any. */
let ctxMenuEl: HTMLElement | null = null;

/** Teardown callbacks for the open menu's dismiss listeners. */
let ctxDismissers: Array<() => void> = [];

/**
 * Close the file context menu (if open) and detach every dismiss listener.
 * Idempotent, so it is safe to call from the view's dispose() as well.
 */
function closeFileContextMenu(): void {
  for (const off of ctxDismissers) {
    try {
      off();
    } catch {
      // The listener was already removed; nothing to do.
    }
  }
  ctxDismissers = [];
  if (ctxMenuEl) {
    ctxMenuEl.remove();
    ctxMenuEl = null;
  }
}

/** Add a listener and return a function that removes it again. */
function onCtx(
  target: EventTarget,
  type: string,
  fn: EventListener,
  capture: boolean
): () => void {
  target.addEventListener(type, fn, capture);
  return () => target.removeEventListener(type, fn, capture);
}

/**
 * Read a file and open the Monaco editor dialog for it.
 *
 * The editability verdict is re-checked here even though the menu item is
 * already disabled for binary/unsupported files: the check is cheap and keeps
 * the write path guarded no matter how the menu was reached.
 */
async function startEditFile(
  filePath: string,
  fileName: string,
  editable: boolean,
  isRemote: boolean
): Promise<void> {
  // The model name lets the main process resolve the remote server's
  // credentials when the path is an ssh:// URL; it is ignored for local files.
  const modelName = currentModelName ?? undefined;
  closeFileContextMenu();
  if (!editable) return;

  const axle = getAxle();
  if (
    !axle ||
    typeof axle.canEditFile !== 'function' ||
    typeof axle.readFileRaw !== 'function' ||
    typeof axle.writeFileRaw !== 'function'
  ) {
    return;
  }

  try {
    const verdict = await axle.canEditFile(filePath, modelName);
    if (!verdict || !verdict.editable) {
      window.alert(verdict && verdict.reason ? verdict.reason : 'This file cannot be edited.');
      return;
    }

    const read = await axle.readFileRaw(filePath, modelName);
    if (!read || !read.ok || typeof read.content !== 'string') {
      window.alert((read && read.error) || 'Unable to read this file.');
      return;
    }

    const save = async (text: string) => {
      const written = await axle.writeFileRaw!(filePath, text, modelName);
      // A save deliberately does NOT refresh the Files tab: overwriting an
      // existing file changes neither its name nor its position in the tree,
      // so a rebuild would only make the card blink for no visible benefit.
      // Remote directories have no filesystem watcher, but they do not need
      // one here - pollExpandedDirs() re-lists expanded folders on a timer and
      // repaints a folder only when its listing signature actually changed.
      return written;
    };

    // Default destination: the tabbed view space between the chat and the dock.
    // An editable file has ALREADY passed the main-process checks above:
    // canEditFile ran the shared isTextFile() verdict, whose unknown-extension
    // branch SNIFFS the leading bytes, so this file is text whatever its
    // extension happens to look like. The renderer cannot import common.ts
    // (that module pulls in fs/ssh2), so the local mirror isTextFilePath()
    // only knows the extension maps and answers false for a text file whose
    // extension is unlisted, absent or unrecognised - which used to short-
    // circuit this condition and send the request straight to the modal
    // editor, even though the view space could draw the file perfectly well.
    // So the view space is asked FIRST and unconditionally. It still returns
    // false when the area is missing or cannot render a text tab, which is the
    // ONLY cue to fall back to the modal editor below and keep the old
    // behaviour; an SVG likewise still opens as an editable Monaco tab because
    // the text route no longer depends on a preferred label.
    if (
      openInViewSpace({
        filePath,
        fileName,
        kind: 'text',
        content: read.content,
        save
      })
    ) {
      return;
    }

    openFileEditor({
      fileName,
      filePath,
      content: read.content,
      save
    });
  } catch (e) {
    console.error('[filesTab] Failed to open the editor for', filePath, e);
    window.alert(e instanceof Error ? e.message : String(e));
  }
}

/**
 * Show a file in the read-only viewer named by the verdict's `kind`.
 *
 * An IMAGE opens in the image preview dialog (readImageFile -> data: URI). A
 * TEXT file opens in the SAME Monaco dialog the 'Edit' item uses, but built
 * view-only: no save callback is supplied, so no Save button is rendered, the
 * buffer cannot be typed into and no changes can ever be written back. Both
 * kinds read through the channel that already exists for them, so the read
 * path stays as guarded as it was.
 *
 * The verdict is re-checked here even though the menu item is already
 * disabled for other files: the check is cheap and keeps the read path guarded
 * no matter how the menu was reached. Failures surface through window.alert,
 * exactly like the 'Edit' path.
 */
/** True when the path names an .html or .htm file (case-insensitive). */
function isHtmlFilePath(p: string): boolean {
  return /\.(html|htm)$/i.test(p);
}

async function startViewFile(
  filePath: string,
  fileName: string,
  viewable: boolean,
  kind: 'image' | 'text' | ''
): Promise<void> {
  const modelName = currentModelName ?? undefined;
  closeFileContextMenu();
  if (!viewable) return;

  const axle = getAxle();
  if (!axle) return;

  // TEXT: reuse the raw reader the 'Edit' item already uses (no code fence, no
  // CSV-to-table rendering) and mount it in a VIEW-ONLY editor. Because no
  // save callback is passed, openFileEditor renders no Save button, refuses
  // edits and never asks to discard anything on close.
  if (kind === 'text') {
    if (typeof axle.readFileRaw !== 'function') return;
    try {
      const read = await axle.readFileRaw(filePath, modelName);
      if (!read || !read.ok || typeof read.content !== 'string') {
        window.alert((read && read.error) || 'Unable to read this file.');
        return;
      }
      // HTML: 'View' on an .html/.htm file renders the page in an embedded
      // Chromium view inside a MODAL dialog (see src/htmlPreview.ts) instead of
      // dropping its raw source into a view-space tab. A LOCAL file is loaded
      // through a file:// URL so sibling assets resolve; a REMOTE (ssh://) file
      // cannot be reached that way, so its already-read source is passed in and
      // the modal renders it from a blob: URL. The 'Edit' action is unchanged:
      // it still opens the source in the Monaco editor.
      if (isHtmlFilePath(filePath)) {
        openHtmlPreview({ fileName, filePath, content: read.content });
        return;
      }

      // MARKDOWN first: a .md file is ALSO a text file (its source stays
      // editable through 'Edit'), so the text branch below would otherwise win
      // and show the raw source. 'View' on a markdown file is asking for the
      // formatted document, so it goes to the markdown kind, which renders the
      // source to HTML in a view-space tab. isTextFilePath must keep returning
      // true for .md for the 'Edit' action, which is why this test comes first
      // rather than replacing it.
      if (
        isMarkdownFilePath(filePath) &&
        openInViewSpace({
          filePath,
          fileName,
          kind: 'markdown',
          content: read.content
        })
      ) {
        return;
      }

      // VIEW MODE IS FOR MARKUP ONLY (svg / html / md - see
      // isViewOnlyTextFilePath in src/viewSpace.ts). A code file has nothing to
      // preview, so it opens EDITABLE here: a read-only Monaco tab over a .ts
      // can be scrolled but never corrected. readOnly keeps the view-only
      // guarantees (no Save button, no edits, no discard prompt) for the markup
      // that really is view-only. A declined request falls back to the modal.
      //
      // The view space is asked FIRST and unconditionally, exactly like the
      // 'Edit' path in startEditFile: a text file has already passed the
      // main-process canViewFile verdict, so its bytes are known to BE text
      // whatever the extension happens to look like. The renderer-side
      // isTextFilePath() mirror cannot sniff bytes (it only knows the three
      // extension tables, because it must not import common.ts) and answers
      // false for an unlisted or absent extension, which is what used to send
      // a perfectly readable Makefile / .gitignore / README to the modal
      // viewer instead of a tab. openInViewSpace still returns false when the
      // area is missing or refuses the requested kind (a raster image is
      // refused for 'text'), and that remains the ONLY cue for the fallback
      // below, so a genuinely unrenderable file still reaches the modal.
      const viewOnly = isViewOnlyTextFilePath(filePath);
      // An EDITABLE tab (a code file, which has no view mode) must be able to
      // persist, so it gets the same write channel startEditFile uses. A
      // view-only markup tab gets none: the editor then renders no Save button
      // and refuses edits, exactly as before.
      const save =
        !viewOnly && typeof axle.writeFileRaw === 'function'
          ? async (text: string) => await axle.writeFileRaw!(filePath, text, modelName)
          : undefined;
      if (
        openInViewSpace({
          filePath,
          fileName,
          kind: 'text',
          content: read.content,
          readOnly: viewOnly,
          save: viewOnly ? undefined : save
        })
      ) {
        return;
      }

      openFileEditor({
        fileName,
        filePath,
        content: read.content,
        readOnly: viewOnly,
        save: viewOnly ? undefined : save
      });
    } catch (e) {
      console.error('[filesTab] Failed to view the text file', filePath, e);
      window.alert(e instanceof Error ? e.message : String(e));
    }
    return;
  }

  if (typeof axle.readImageFile !== 'function') return;

  try {
    const result = await axle.readImageFile(filePath, modelName);
    if (
      !result ||
      !result.ok ||
      typeof result.base64 !== 'string' ||
      typeof result.mimeType !== 'string'
    ) {
      window.alert((result && result.error) || 'Unable to read this image.');
      return;
    }

    // Default destination: an image tab in the view space, which embeds the
    // very same viewer this function used to open modally. A declined request
    // (area absent, or the kind cannot be rendered here) falls back to the
    // modal preview below so the action never silently does nothing.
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
    console.error('[filesTab] Failed to open the image viewer for', filePath, e);
    window.alert(e instanceof Error ? e.message : String(e));
  }
}

// The right-click file menu was REMOVED: a selected row shows its own copy /
// view / edit buttons, so startViewFile and startEditFile are now reached from
// there. closeFileContextMenu is kept because the listing teardown and the
// dialogs still call it to drop any stale dismissers.

// Row icons (folder / per-file-type) are produced as inline SVG documents by
// src/icons.ts (getFileIcon). There are no glyph constants here any more.

// ---- Filesystem change tracking (LOCAL and REMOTE directories) ----
//
// The tab polls ONLY the current working directory and the sub-directories the
// user has EXPANDED, so the whole tree is never walked. A single background
// loop (FS_POLL_INTERVAL ms) re-lists every tracked directory, compares the
// fresh listing with the signature cached when that directory was last painted
// and re-renders just the directories whose contents actually changed.
//
// Because the loop drives the listing itself it works for LOCAL folders (listed
// via listEntries) and for REMOTE ssh:// folders (listed via listRemoteDir)
// alike. An OS filesystem watcher could only ever cover the LOCAL case, which is
// why polling is used for both.

/** Interval (ms) between two passes of the expanded-folder refresh loop. */
const FS_POLL_INTERVAL = 500;

/** Per-rendered-directory registry: key -> its container + re-render. */
interface DirRender {
  container: HTMLElement;
  /** Re-list and repaint this directory in place (keeps expansion state). */
  rerender: () => Promise<void>;
  /** 'local' for a filesystem path, 'remote' for an ssh:// path. */
  kind: 'local' | 'remote';
  /** The RAW directory path (no key prefix), as expected by the bridge. */
  dir: string;
  /** Remote server name (remote entries only). */
  server?: string;
}
const dirRegistry = new Map<string, DirRender>();

/**
 * Keys of the directories currently tracked by the poll loop, LOCAL and REMOTE.
 *
 * A LOCAL key is the plain absolute path; a REMOTE key is prefixed with
 * 'ssh://<server>' (see dirKey) so the same path on two servers never clashes.
 * Every rendered directory is tracked, including the working directory itself,
 * so new or removed entries in the root listing show up without user action.
 */
const expandedDirs = new Set<string>();

/** Last painted listing signature per directory (change detection). */
const dirSignatures = new Map<string, string>();

/** Handle of the background refresh loop, or null when it is not running. */
let pollTimer: number | null = null;

/** Guard so a slow listing never overlaps the next tick of the loop. */
let pollInFlight = false;

/**
 * Render epoch, bumped by {@link clearDirTracking} whenever the listing is
 * reloaded for a NEW working directory (or torn down).
 *
 * Every render and every poll pass captures the epoch when it starts and
 * compares it again after each await: work that was already in flight when the
 * working directory changed must be DROPPED instead of painted. An SSH listing
 * easily outlives the click that switched to a local folder - without this, the
 * late remote listing was painted over the freshly rendered local one AND
 * re-registered the remote directory with the poll loop, which then kept
 * repainting it: the tab looked stuck on the remote folder although the working
 * directory had really changed.
 */
let renderEpoch = 0;

/** Normalize a path for ancestor/descendant comparison (sep + trailing). */
function normalizeDirPath(dir: string): string {
  return dir.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** True when `dir` equals `ancestor` or lives under it. */
function isAncestor(ancestor: string, dir: string): boolean {
  const a = normalizeDirPath(ancestor);
  const d = normalizeDirPath(dir);
  if (!a) return false;
  return a === d || d.startsWith(a + '/');
}

/** Registry/expansion key for a directory (remote paths are server-scoped). */
function dirKey(kind: 'local' | 'remote', dir: string, server?: string): string {
  return kind === 'remote' ? 'ssh://' + (server || '') + normalizeDirPath(dir) : dir;
}

/** Signature that detects a change in a LOCAL listing (names + types). */
function localSignature(entries: DirEntry[]): string {
  return entries
    .map((e) => (e.type === 'folder' ? 'd:' : 'f:') + e.name)
    .sort()
    .join('\n');
}

/** Signature that detects a change in a REMOTE listing (raw remote names). */
function remoteSignature(names: string[]): string {
  return names.slice().sort().join('\n');
}

/** Start the background refresh loop (idempotent). */
function startPolling(): void {
  if (pollTimer !== null) return;
  pollTimer = window.setInterval(() => {
    void pollExpandedDirs();
  }, FS_POLL_INTERVAL);
}

/** Stop the background refresh loop (idempotent). */
function stopPolling(): void {
  if (pollTimer === null) return;
  window.clearInterval(pollTimer);
  pollTimer = null;
}

/**
 * One pass of the background loop: re-list every tracked directory, LOCAL or
 * REMOTE, and repaint the ones whose contents changed since they were painted.
 * An unchanged folder costs one listing call and never touches the DOM, so the
 * loop does not cause the blink a blind re-render would.
 */
async function pollExpandedDirs(): Promise<void> {
  if (pollInFlight) return;
  const axle = getAxle();
  if (!axle) return;

  const keys = Array.from(expandedDirs).filter((k) => dirRegistry.has(k));
  if (keys.length === 0) {
    // Nothing tracked any more (tab torn down): let the loop idle.
    stopPolling();
    return;
  }

  // Capture the epoch of THIS pass: when the working directory changes while a
  // listing is in flight (clearDirTracking bumps the epoch) the result belongs
  // to the previous directory and must be dropped instead of repainted - a slow
  // SSH listing otherwise overwrote the freshly rendered local listing and
  // re-registered the remote folder with the poll loop.
  const epoch = renderEpoch;

  pollInFlight = true;
  try {
    for (const key of keys) {
      // The folder may have been collapsed while an earlier listing ran.
      if (!expandedDirs.has(key)) continue;
      const entry = dirRegistry.get(key);
      if (!entry) continue;
      // A newer working directory superseded this pass: stop immediately.
      if (epoch !== renderEpoch) return;

      let fresh: string | null = null;
      try {
        if (entry.kind === 'remote') {
          if (typeof axle.listRemoteDir !== 'function') continue;
          const res = await axle.listRemoteDir(
            entry.server || '',
            entry.dir || undefined,
            true,
            currentModelName ?? undefined
          );
          if (res && !res.error) fresh = remoteSignature(res.dirs || []);
        } else {
          if (typeof axle.listEntries !== 'function') continue;
          fresh = localSignature(await axle.listEntries(entry.dir));
        }
      } catch {
        // A transient failure (server hiccup, folder deleted) is ignored; the
        // next tick simply retries.
        continue;
      }

      // The working directory may have changed while the listing was in
      // flight: drop the result instead of repainting the old tree.
      if (epoch !== renderEpoch) return;
      // The folder may also have been collapsed (or the tab disposed) in the
      // meantime, which removed it from the tracking registry.
      if (!expandedDirs.has(key) || dirRegistry.get(key) !== entry) continue;

      if (fresh === null || dirSignatures.get(key) === fresh) continue;

      // Contents changed: remember the new signature and repaint in place.
      dirSignatures.set(key, fresh);
      try {
        await entry.rerender();
      } catch (e) {
        console.error('[filesTab] refresh failed for', entry.dir, e);
      }
    }
  } finally {
    // Only release the in-flight flag when this pass still owns the current
    // epoch: a newer pass started after a working-directory change must not
    // have its own flag cleared by this (now stale) one.
    if (epoch === renderEpoch) {
      pollInFlight = false;
    }
  }
}

/**
 * Forget a directory and every tracked directory beneath it: drop their registry
 * entries, expansion flags and cached signatures so the poll loop stops listing
 * hidden folders. Used when a folder row is COLLAPSED.
 */
function forgetSubtree(dir: string): void {
  for (const key of Array.from(dirRegistry.keys())) {
    if (isAncestor(dir, key)) {
      dirRegistry.delete(key);
      expandedDirs.delete(key);
      dirSignatures.delete(key);
    }
  }
  // The collapsed folder itself may not be registered any more; make sure its
  // own key is gone so a later expand starts from a fresh listing.
  expandedDirs.delete(dir);
  dirSignatures.delete(dir);
}

/**
 * Drop ALL directory tracking (registry, expansion flags, cached signatures) and
 * stop the poll loop. Used when the listing is reloaded for a new working
 * directory and when the view is disposed.
 */
function clearDirTracking(): void {
  stopPolling();
  // Invalidate every render / poll pass that is already in flight: whatever it
  // is listing belongs to the OLD working directory and must not be painted
  // (nor re-registered with the poll loop) after this point.
  renderEpoch++;
  expandedDirs.clear();
  dirRegistry.clear();
  dirSignatures.clear();
  pollInFlight = false;
  // The tracked rows are gone, so drop the selection (highlight AND the entry
  // the toolbar acts on) and re-evaluate the buttons.
  selectedFileKey = null;
  selectedRowEl = null;
  selectedEntry = null;
  updateActionButtons();
}

/** Join a child name onto a LOCAL directory path using the path's separator. */
function joinPath(dir: string, name: string): string {
  if (!dir) return name;
  const sep = dir.includes('\\') ? '\\' : '/';
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}

/**
 * Join a child name onto a REMOTE directory path. Remote hosts are
 * Linux-like, so '/' is always used as the separator.
 */
function joinRemotePath(dir: string, name: string): string {
  if (!dir) return '/' + name;
  return dir.endsWith('/') ? dir + name : dir + '/' + name;
}

/**
 * Path of a LOCAL file relative to the current working directory (`rootPath`),
 * always using '/' separators. Used when a double-clicked file is inserted into
 * the chat box: the typed path then resolves FROM the working directory, so the
 * file can be opened without the reader having to guess where it lives. When the
 * root is unknown, or the entry somehow sits outside it (a '..' listing), the
 * bare name is returned so the behaviour degrades to the previous one.
 */
function relativeToRoot(dir: string, name: string): string {
  const root = normalizeDirPath(rootPath);
  if (!root) return name;
  const full = normalizeDirPath(joinPath(dir, name));
  // Compare case-insensitively so a Windows drive letter typed in a different
  // case ('C:' vs 'c:') still matches the root the listing was rendered for.
  const lowerFull = full.toLowerCase();
  const lowerRoot = root.toLowerCase();
  if (lowerFull === lowerRoot) return name;
  if (lowerFull.startsWith(lowerRoot + '/')) {
    const rel = full.slice(root.length + 1).replace(/^\/+/, '');
    return rel || name;
  }
  return name;
}

// ---- Drag-and-drop MOVE ----
//
// A row can be DRAGGED onto a folder row - or onto a listing's own empty area,
// which means 'move it into this directory' - to relocate it. The move itself is
// performed by the MAIN process (axle:moveEntry), so ONE drag works for LOCAL
// and REMOTE entries alike: this module only carries the entry's path and asks
// for the move, and renames never have a second implementation in the renderer.

/**
 * Custom MIME marking a drag that started in this listing.
 *
 * A file dragged in from Explorer/Finder carries 'Files' and text, never this
 * type, so a foreign drag can never be mistaken for a move of one of our rows
 * (which would send an arbitrary path to the rename handler).
 */
const DRAG_MIME = 'application/x-axle-files-entry';

/** True when this drag carries one of OUR entries. */
function isEntryDrag(ev: DragEvent): boolean {
  const dt = ev.dataTransfer;
  if (!dt) return false;
  // getData() is BLOCKED during dragover (protected mode), so the type list is
  // the only thing a drop target may inspect before the drop actually happens.
  const types = dt.types ? Array.from(dt.types) : [];
  return types.indexOf(DRAG_MIME) >= 0;
}

/** Read the dragged entry's path from a completed drop. */
function draggedEntryPath(ev: DragEvent): string {
  const dt = ev.dataTransfer;
  if (!dt) return '';
  try {
    return dt.getData(DRAG_MIME) || '';
  } catch {
    return '';
  }
}

/** Show a move failure as a hint at the top of the listing, then fade it. */
function showMoveError(message: string): void {
  if (!bodyEl) return;
  const hint = document.createElement('div');
  hint.className = 'files-hint files-move-error';
  hint.textContent = message;
  bodyEl.insertBefore(hint, bodyEl.firstChild);
  // Self-expiring: the poll loop repaints directories underneath it, and a
  // failure from an earlier drag must not outlive the next one.
  window.setTimeout(() => hint.remove(), 6000);
}

/**
 * Move `srcPath` into `destDirPath` and repaint the listing.
 *
 * The destination is a DIRECTORY - the entry keeps its own name - so a drop can
 * never rename anything by accident. Main refuses cross-world moves, an existing
 * destination name and a folder dropped inside itself, and reports each as an
 * error this surfaces verbatim.
 */
async function moveInto(srcPath: string, destDirPath: string): Promise<void> {
  const axle = getAxle();
  if (!axle || typeof axle.moveEntry !== 'function') {
    showMoveError('Moving entries is unavailable: the application bridge is not ready.');
    return;
  }
  let result: { ok: boolean; error?: string; path?: string };
  try {
    result = await axle.moveEntry(srcPath, destDirPath, currentModelName ?? undefined);
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  if (!result.ok) {
    showMoveError(result.error || 'The move failed.');
    return;
  }

  // Reveal the DESTINATION before repainting, so the entry is visible where it
  // arrived rather than only at its old location (where it no longer is).
  // ensureExpanded() records the folder so the restore pass in renderDir /
  // renderRemoteDir opens it - the same trick Paste uses after a copy.
  if (destDirPath.indexOf('ssh://') === 0) {
    const withoutScheme = destDirPath.slice('ssh://'.length);
    const cut = withoutScheme.indexOf('/');
    const server = cut === -1 ? withoutScheme : withoutScheme.slice(0, cut);
    const dir = cut === -1 ? '/' : withoutScheme.slice(cut);
    ensureExpanded({ dir, remote: true, server });
  } else {
    ensureExpanded({ dir: destDirPath, remote: false, server: '' });
  }

  // Repaint WITHOUT resetting the tracked directories.
  //
  // This used to call refreshFiles(), which goes through loadRoot() and clears
  // the tracking on purpose (it is meant for a NEW working directory). Clearing
  // it COLLAPSES every expanded sub-folder, so moving a file into an expanded
  // folder - or into the root while any sub-folder was open - made it vanish: the
  // file was moved correctly, but the listing that would have shown it had been
  // folded away. refreshListingInPlace() re-lists the same root and re-opens the
  // folders still recorded in expandedDirs, so the entry is on screen where it
  // landed.
  void refreshListingInPlace();
}

/**
 * Make `row` draggable-BY-ITS-NAME carrying `path` (the entry's full path).
 *
 * The drag HANDLE is the row's name span, not the row itself: the row is a
 * full-width highlighted strip that also holds the caret, the icon and the
 * action buttons, so making IT draggable started a drag from anywhere on the
 * bar - including a press meant for a button or for the highlight alone. Only
 * the name is draggable now, which is also the only part that reads as the
 * entry's label.
 *
 * `asImage` additionally publishes the SAME path under the chat box's image
 * MIME, so an image row can be dropped either on a folder (MOVE, DRAG_MIME) or
 * on the chat input (ATTACH, FILES_IMAGE_DRAG_MIME). A non-image row carries
 * only DRAG_MIME, so the chat box ignores it and moving behaves as before.
 */
function makeDraggable(
  row: HTMLElement,
  handle: HTMLElement,
  path: string,
  asImage = false
): void {
  handle.draggable = true;
  handle.addEventListener('dragstart', (ev) => {
    const dt = ev.dataTransfer;
    if (!dt || !path) {
      ev.preventDefault();
      return;
    }
    // BOTH gestures stay available for an image: 'copyMove' lets a folder
    // still report 'move' while the chat input reports 'copy'.
    dt.effectAllowed = asImage ? 'copyMove' : 'move';
    dt.setData(DRAG_MIME, path);
    if (asImage) {
      dt.setData(FILES_IMAGE_DRAG_MIME, path);
    }
    // The ROW is painted, not the handle: the feedback should read as 'this
    // entry is being moved', so the whole bar highlights while only its name
    // is the grip.
    row.classList.add('dragging');
  });
  handle.addEventListener('dragend', () => row.classList.remove('dragging'));
}

/**
 * Elements already wired as drop targets.
 *
 * Rows are recreated by every render, but a listing CONTAINER is reused: the
 * poll loop repaints it by clearing its innerHTML. Wiring the container again on
 * each pass would stack a second (third, fourth...) set of dragover/drop
 * listeners on the same element, so each element is wired exactly once.
 */
const dropTargetsWired = new WeakSet<HTMLElement>();

/**
 * The CURRENT destination directory of each wired drop target.
 *
 * The destination cannot live in the listener closure: a listing CONTAINER is
 * reused for every working directory this tab shows, and it is wired only once
 * (see dropTargetsWired). A closure would therefore keep the directory from the
 * moment of first wiring, so after the working directory had changed, dropping
 * an entry into the visible root would move it into the OLD directory - the file
 * simply vanished from the listing. Recording the path on each call and reading
 * it at DROP time keeps the destination in step with what is on screen.
 */
const dropTargetPaths = new WeakMap<HTMLElement, string>();

/**
 * The element currently painted as a drop destination, if any.
 *
 * The highlight is module state rather than per-element state because a drop
 * target NESTS: the listing container wraps every folder row, so crossing the
 * container's background painted it too. When the drop then landed on a row,
 * that row's handler called stopPropagation - so the container's own drop
 * handler never ran, never removed the class, and because the container element
 * SURVIVES every repaint (only its innerHTML is cleared) the blue mask stayed
 * painted over the whole Files tab. Tracking the one highlighted element here
 * means taking the highlight away from the previous target no matter which
 * element the pointer moved to, and clearing it from a single place when the
 * gesture ends.
 */
let activeDropEl: HTMLElement | null = null;

/** Paint `el` as the drop destination, un-painting whatever carried it before. */
function setActiveDropTarget(el: HTMLElement): void {
  if (activeDropEl === el) return;
  clearActiveDropTarget();
  activeDropEl = el;
  el.classList.add('drop-target');
}

/** Un-paint the current drop destination (idempotent). */
function clearActiveDropTarget(): void {
  if (!activeDropEl) return;
  activeDropEl.classList.remove('drop-target');
  activeDropEl = null;
}

// A drag ends with a drop OR with dragend on the SOURCE (dropped outside, or
// cancelled with Escape). Listening at the document covers both, and covers a
// drop that any handler - including one that stopped propagation - received, so
// no drop can leave the mask behind. Registered once for the module's lifetime.
if (typeof document !== 'undefined') {
  document.addEventListener('drop', () => clearActiveDropTarget(), true);
  document.addEventListener('dragend', () => clearActiveDropTarget(), true);
}

/** Let `el` accept entries dragged onto it, moving them into `dirPath`. */
function makeDropTarget(el: HTMLElement, dirPath: string): void {
  // Recorded BEFORE the idempotence check on purpose: a reused container (the
  // root listing survives every working-directory change) must report the
  // directory it shows NOW, and it is only ever wired once below.
  dropTargetPaths.set(el, dirPath);
  if (dropTargetsWired.has(el)) return;
  dropTargetsWired.add(el);
  el.addEventListener('dragover', (ev) => {
    if (!isEntryDrag(ev)) return;
    // preventDefault is what marks this element as a valid drop target.
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
    setActiveDropTarget(el);
  });
  el.addEventListener('dragleave', (ev) => {
    // Moving onto a CHILD fires dragleave on the parent as well; ignoring those
    // is what keeps the highlight from flickering as the pointer crosses a row.
    const to = ev.relatedTarget as Node | null;
    if (to && el.contains(to)) return;
    // Only step down if this element is the one currently painted: a child row
    // may have taken the highlight over, and leaving it must not clear that.
    if (activeDropEl === el) clearActiveDropTarget();
  });
  el.addEventListener('drop', (ev) => {
    if (!isEntryDrag(ev)) return;
    ev.preventDefault();
    ev.stopPropagation();
    clearActiveDropTarget();
    const src = draggedEntryPath(ev);
    // Read the destination NOW rather than closing over the value passed at
    // wiring time: a listing container outlives every working-directory change
    // and is wired only once, so the captured path could point at a directory
    // this tab no longer shows.
    const dest = dropTargetPaths.get(el) || dirPath;
    if (src) void moveInto(src, dest);
  });
}

/** Read the bridge (may be undefined during early startup). */
function getAxle(): Partial<FilesBridge> | undefined {
  return (window as unknown as AxleWithFiles).axle;
}

/** Append a hint/placeholder line into a specific container. */
function hintInto(container: HTMLElement, text: string): void {
  const hint = document.createElement('div');
  hint.className = 'files-hint';
  hint.textContent = text;
  container.appendChild(hint);
}

/** Show a short text line in the root listing body (clears it first). */
function showHint(text: string): void {
  if (!bodyEl) return;
  bodyEl.innerHTML = '';
  hintInto(bodyEl, text);
}

/** Reflect a directory (or ssh:// label) in the editable path box. */
function setDisplayedPath(value: string): void {
  displayedPath = value;
  // The shared path box owns the field: setPath repaints the read-only line
  // AND (for the editable variant) the field, and refuses to clobber a value
  // the user is typing in.
  if (pathBox) {
    pathBox.setPath(value);
  }
  if (pathInputEl) {
    pathInputEl.title = value;
  }
}

/**
 * List a LOCAL directory and render its children into `container`, folders
 * first and alphabetically within each group. Folder rows carry a disclosure
 * caret and a lazily-loaded children container; file rows are simple leaves.
 * Row styling mirrors the 'Change Dir' dialog's list rows.
 */
async function renderDir(container: HTMLElement, dir: string): Promise<void> {
  const axle = getAxle();
  if (!axle || typeof axle.listEntries !== 'function') {
    hintInto(container, 'File listing is unavailable: the application bridge is not ready.');
    return;
  }

  // Capture the epoch of this render: when the working directory changes while
  // the listing is in flight (clearDirTracking bumps the epoch) this result
  // belongs to the previous directory and must be dropped instead of painted.
  const epoch = renderEpoch;
  const trackKey = dirKey('local', dir);

  let entries: DirEntry[] = [];
  try {
    entries = await axle.listEntries(dir);
  } catch (e) {
    console.error('[filesTab] listEntries failed for', dir, e);
    entries = [];
  }

  // A newer working directory started while we awaited: drop this listing
  // BEFORE it can paint anything or re-register the old directory.
  if (epoch !== renderEpoch) return;

  // Register this directory with the background poll loop so a change on disk
  // is picked up on the next tick and this exact spot is re-listed in place,
  // without any per-directory OS watcher. This happens AFTER the staleness
  // check so a stale render can never re-track the previous directory.
  dirRegistry.set(trackKey, {
    container,
    rerender: () => renderDir(container, dir),
    kind: 'local',
    dir,
  });
  expandedDirs.add(trackKey);
  startPolling();

  // Cache the signature of what is about to be painted: the poll loop compares
  // each fresh listing against it and only repaints directories that changed.
  dirSignatures.set(trackKey, localSignature(entries));

  // Rebuild from scratch so a re-render (from a change event) never duplicates
  // rows while preserving the expanded sub-directories restored below.
  container.innerHTML = '';

  // Dropping onto the listing's own area means 'move it INTO this directory',
  // which is the only drop a listing offers when it holds no sub-folders.
  // makeDropTarget() is idempotent, so re-rendering this container is safe.
  makeDropTarget(container, dir);

  if (entries.length === 0) {
    hintInto(container, '(empty)');
    return;
  }

  // Folders first, then files; case-insensitive alphabetical within each group.
  const sorted = entries.slice().sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });

  // Folder rows are remembered so still-expanded ones can be re-opened and
  // re-listed after this (re)render, keeping the current dir and every expanded
  // sub-directory up to date.
  const folderRows: { childPath: string; children: HTMLElement; caret: HTMLElement }[] = [];

  for (const entry of sorted) {
    const row = document.createElement('div');
    row.className = 'files-item ' + (entry.type === 'folder' ? 'folder' : 'file');

    // Leading caret: toggles folders; empty on files so names stay aligned.
    const caret = document.createElement('span');
    caret.className = 'files-caret';

    const icon = document.createElement('span');
    icon.className = 'files-item-icon';

    const name = document.createElement('span');
    name.className = 'files-item-name';
    name.textContent = entry.name;

    row.appendChild(caret);
    row.appendChild(icon);
    row.appendChild(name);

    if (entry.type === 'folder') {
      const childPath = joinPath(dir, entry.name);
      const key = fileKey(dir, entry.name);

      caret.textContent = '\u25b8'; // collapsed triangle
      icon.innerHTML = getFileIcon(entry.name, true);

      // Re-apply the highlight AND its action strip when a poll-driven re-render
      // rebuilds the row, so a selected FOLDER keeps looking selected and keeps
      // its buttons (files do the same below).
      restoreSelectedRow(row, key, {
        dir,
        name: entry.name,
        type: 'folder',
        remote: false,
        path: childPath
      });

      const children = document.createElement('div');
      children.className = 'files-children';
      children.classList.add('hidden');

      container.appendChild(row);
      container.appendChild(children);

      // A single click both selects and expands/collapses this folder. There is
      // no double-click handler any more, so the click acts at once; the folder
      // path reaches the chat box through the row's own copy button.
      row.title = 'Click to expand or collapse, select to show its actions';

      // Drag-and-drop MOVE. This folder is both a SOURCE (drag its NAME onto
      // another folder to relocate the whole tree) and a DESTINATION (drop a
      // file or folder here to move it inside). Both are one call to
      // axle:moveEntry, so the same gesture works for local and remote rows.
      // The name span is the grip; the row only shows the drag feedback.
      makeDraggable(row, name, childPath);
      makeDropTarget(row, childPath);

      row.addEventListener('click', () => {
        // Selecting the folder first makes the Delete action apply to it; the
        // expand/collapse behaviour below is unchanged.
        markSelected(row, key, {
          dir,
          name: entry.name,
          type: 'folder',
          remote: false,
          path: childPath
        });
        // The single click acts IMMEDIATELY: there is no double-click handler
        // left to wait for, so the toggle no longer sits behind a 250ms timer.
        const expanded = !children.classList.contains('hidden');
        if (!expanded) {
          // Expanding: track it with the poll loop so later changes on disk are
          // noticed, and lazily list it the first time it is opened.
          expandedDirs.add(dirKey('local', childPath));
          startPolling();
          children.classList.remove('hidden');
          caret.textContent = '\u25be'; // expanded triangle
          if (children.childElementCount === 0) {
            void renderDir(children, childPath);
          }
        } else {
          // Collapsing: stop tracking this folder AND every expanded descendant
          // and drop the now-hidden content so a later expand re-lists it fresh.
          children.classList.add('hidden');
          caret.textContent = '\u25b8';
          children.innerHTML = '';
          forgetSubtree(dirKey('local', childPath));
        }
      });

      folderRows.push({ childPath, children, caret });
    } else {
      icon.innerHTML = getFileIcon(entry.name, false);

      // SINGLE-CLICKING a file selects it and HIGHLIGHTS its name (via the
      // .selected class in workingDir.css), moving the highlight off any other
      // row so only one file name is highlighted at a time. The selection is
      // re-applied below when this directory is re-rendered after a change.
      const key = fileKey(dir, entry.name);
      // Declared ONCE and shared by the restore path and the click handler, so
      // both describe the same entry: a repaint re-applies the highlight AND
      // rebuilds the action strip, and a click selects the very same thing.
      const sel: SelectedEntry = {
        dir,
        name: entry.name,
        type: 'file',
        remote: false,
        path: joinPath(dir, entry.name)
      };
      restoreSelectedRow(row, key, sel);
      row.addEventListener('click', () => {
        markSelected(row, key, sel);
      });

      // Drag this file BY ITS NAME onto a folder row (or onto the listing's own
      // area) to MOVE it there. The move itself is main's job, so the same
      // gesture works for local and remote rows (axle:moveEntry). An IMAGE is
      // additionally offered to the chat box, which attaches it when dropped
      // there.
      makeDraggable(row, name, joinPath(dir, entry.name), isImageFileName(entry.name));

      // A single click selects this file; its path reaches the chat box through
      // the row's own copy button instead of a double-click, so a click never
      // has to be held back waiting for a possible second one.
      row.title = 'Click to select, then use its actions to copy, view or edit';

      // There is NO right-click menu any more: selecting the row reveals the
      // copy / view / edit buttons at its right edge, which is one click less
      // and leaves the pointer free. A right-click is therefore inert.

      container.appendChild(row);
    }
  }

  // Restore previously-expanded sub-directories: re-open them and re-list their
  // content so a change-driven re-render refreshes the current directory AND
  // all of its expanded sub-directories, while collapsed ones stay untouched.
  for (const fr of folderRows) {
    if (expandedDirs.has(fr.childPath)) {
      fr.children.classList.remove('hidden');
      fr.caret.textContent = '\u25be'; // expanded triangle
      void renderDir(fr.children, fr.childPath);
    }
  }
}

/**
 * List a REMOTE directory (folders only, since the bridge returns just dir
 * names) and render its children into `container`, alphabetically. Folder rows
 * carry a disclosure caret and a lazily-loaded children container; expanding a
 * folder lists its children via listRemoteDir with a '/'-joined remote path.
 *
 * Returns the RESOLVED remote path reported by the server (used to populate the
 * editable path box); on error or empty it returns `dir` unchanged.
 */
async function renderRemoteDir(
  container: HTMLElement,
  server: string,
  dir: string
): Promise<string> {
  const axle = getAxle();
  if (!axle || typeof axle.listRemoteDir !== 'function') {
    hintInto(container, 'Remote listing is unavailable: the application bridge is not ready.');
    return dir;
  }

  // Capture the epoch of this render: an SSH listing is slow enough to outlive
  // the click that switched to a LOCAL folder, and a late remote result must
  // never be painted over the freshly rendered local listing nor re-register
  // the remote folder with the poll loop (which kept the tab stuck on remote).
  const epoch = renderEpoch;

  let result: RemoteDirResult;
  try {
    result = await axle.listRemoteDir(server, dir || undefined, true, currentModelName ?? undefined);
  } catch (e) {
    console.error('[filesTab] listRemoteDir failed for', dir, e);
    if (epoch !== renderEpoch) return dir;
    hintInto(container, 'Remote listing failed: ' + (e instanceof Error ? e.message : String(e)));
    return dir;
  }

  // A newer working directory started while we awaited: drop this listing
  // BEFORE it can paint anything or re-register the old remote directory.
  if (epoch !== renderEpoch) return result.path || dir;

  if (result.error) {
    hintInto(container, result.error);
    return result.path || dir;
  }

  const basePath = result.path || dir;
  const entries = result.dirs || [];

  // Register this remote directory with the SAME background poll loop used for
  // local folders, so ssh:// directories refresh by themselves too (an OS
  // filesystem watcher can never see a remote host). The listing just fetched
  // is cached as the baseline the loop compares against. This happens AFTER
  // the staleness check so a stale render cannot re-track the previous folder.
  const trackKey = dirKey('remote', basePath, server);
  dirRegistry.set(trackKey, {
    container,
    rerender: async (): Promise<void> => {
      await renderRemoteDir(container, server, basePath);
    },
    kind: 'remote',
    dir: basePath,
    server,
  });
  expandedDirs.add(trackKey);
  dirSignatures.set(trackKey, remoteSignature(entries));
  startPolling();

  // The bridge lists remote entries with `ls -1Ap`, which appends a trailing
  // '/' to DIRECTORY names only (files never get one) when includeFiles is
  // true. Split on that marker so folders and files render with the correct
  // icon, mirroring the LOCAL renderer (renderDir).
  // Folder rows are remembered so still-expanded ones can be re-opened and
  // re-listed after this (poll-driven) re-render, keeping the current remote
  // directory and every expanded sub-directory up to date, exactly like the
  // LOCAL renderer does with its folderRows.
  const remoteFolderRows: {
    childPath: string;
    children: HTMLElement;
    caret: HTMLElement;
    reveal: () => void;
  }[] = [];

  const folderNames: string[] = [];
  const fileNames: string[] = [];
  for (const raw of entries) {
    if (raw.endsWith('/')) {
      folderNames.push(raw.slice(0, -1));
    } else {
      fileNames.push(raw);
    }
  }

  // Rebuild from scratch so a poll-driven re-render never duplicates rows; the
  // still-expanded sub-directories are restored at the end of this function.
  container.innerHTML = '';

  // Dropping onto the remote listing's own area moves the entry INTO this remote
  // directory. The ssh:// form is what main needs to pick SFTP rename over the
  // cached session, and makeDropTarget() is idempotent so a poll repaint of this
  // reused container does not stack listeners.
  makeDropTarget(container, 'ssh://' + server + basePath);

  if (folderNames.length === 0 && fileNames.length === 0) {
    hintInto(container, '(empty)');
    return basePath;
  }

  // Folders first, then files; each group case-insensitively alphabetical.
  const sortNames = (a: string, b: string): number =>
    a.localeCompare(b, undefined, { sensitivity: 'base' });
  const sortedFolders = folderNames.slice().sort(sortNames);
  const sortedFiles = fileNames.slice().sort(sortNames);

  for (const name of sortedFolders) {
    const row = document.createElement('div');
    row.className = 'files-item folder';

    const caret = document.createElement('span');
    caret.className = 'files-caret';
    caret.textContent = '\u25b8'; // collapsed triangle

    const icon = document.createElement('span');
    icon.className = 'files-item-icon';
    icon.innerHTML = getFileIcon(name, true);

    const nameEl = document.createElement('span');
    nameEl.className = 'files-item-name';
    nameEl.textContent = name;

    row.appendChild(caret);
    row.appendChild(icon);
    row.appendChild(nameEl);

    const childPath = joinRemotePath(basePath, name);
    const key = fileKey(basePath, name);

    // Re-apply the highlight AND its action strip when a poll-driven re-render
    // rebuilds this row, so a selected remote FOLDER keeps looking selected and
    // keeps its buttons (same as local folders).
    restoreSelectedRow(row, key, {
      dir: basePath,
      name,
      type: 'folder',
      remote: true,
      server,
      path: 'ssh://' + server + childPath
    });

    const children = document.createElement('div');
    children.className = 'files-children';
    children.classList.add('hidden');

    let loaded = false;
    container.appendChild(row);
    container.appendChild(children);

    // Open this row: track it with the poll loop so its remote listing is
    // re-checked every tick, and list its children when they are not loaded yet.
    // Used both by the click handler and by the restore pass at the end of this
    // function, so a poll repaint keeps expanded sub-folders expanded.
    const reveal = (): void => {
      expandedDirs.add(dirKey('remote', childPath, server));
      startPolling();
      if (!loaded) {
        loaded = true;
        void renderRemoteDir(children, server, childPath);
      }
      children.classList.remove('hidden');
      caret.textContent = '\u25be'; // expanded triangle
    };

    // A single click both selects and expands/collapses this remote folder.
    // There is no double-click handler any more, so the click acts at once; the
    // folder name reaches the chat box through the row's own copy button.
    row.title = 'Click to expand or collapse, select to show its actions';

    // Drag-and-drop MOVE, exactly as for a LOCAL folder: this row is a SOURCE
    // (drag its NAME to carry the whole remote tree onto another folder) and a
    // DESTINATION (drop a remote file or folder here). Both ends are ssh://
    // paths on the SAME server, which is the only remote move main allows.
    makeDraggable(row, nameEl, 'ssh://' + server + childPath);
    makeDropTarget(row, 'ssh://' + server + childPath);

    row.addEventListener('click', () => {
      // Selecting the folder first makes the Delete action apply to it; the
      // expand/collapse behaviour below is unchanged.
      markSelected(row, key, {
        dir: basePath,
        name,
        type: 'folder',
        remote: true,
        server,
        path: 'ssh://' + server + childPath
      });
      // The single click acts IMMEDIATELY: there is no double-click handler
      // left to wait for, so the toggle no longer sits behind a 250ms timer.
      const expanded = !children.classList.contains('hidden');
      if (!expanded) {
        reveal();
      } else {
        // Collapsing: stop tracking this folder AND every expanded descendant,
        // then drop the hidden content so a later expand re-lists it fresh.
        children.classList.add('hidden');
        caret.textContent = '\u25b8';
        children.innerHTML = '';
        loaded = false;
        forgetSubtree(dirKey('remote', childPath, server));
      }
    });

    remoteFolderRows.push({ childPath, children, caret, reveal });
  }

  // Files: simple leaves (like the LOCAL renderer's file rows). The empty
  // caret keeps file names aligned with folder names; files do not expand.
  for (const name of sortedFiles) {
    const row = document.createElement('div');
    row.className = 'files-item file';

    const caret = document.createElement('span');
    caret.className = 'files-caret';

    const icon = document.createElement('span');
    icon.className = 'files-item-icon';
    icon.innerHTML = getFileIcon(name, false);

    const nameEl = document.createElement('span');
    nameEl.className = 'files-item-name';
    nameEl.textContent = name;

    row.appendChild(caret);
    row.appendChild(icon);
    row.appendChild(nameEl);

    // SINGLE-CLICKING a remote file selects it and HIGHLIGHTS its name (same
    // behaviour as LOCAL file rows), moving the highlight off any other row so
    // only one file name is highlighted at a time. The selection is re-applied
    // when this remote directory is re-rendered.
    const key = fileKey(basePath, name);
    // Declared ONCE and shared by the restore path and the click handler, so a
    // poll repaint re-applies the highlight AND rebuilds the action strip while
    // a click selects the very same entry.
    const sel: SelectedEntry = {
      dir: basePath,
      name,
      type: 'file',
      remote: true,
      server,
      path: 'ssh://' + server + joinRemotePath(basePath, name)
    };
    restoreSelectedRow(row, key, sel);
    row.addEventListener('click', () => {
      markSelected(row, key, sel);
    });

    // Drag this remote file onto a remote folder row to MOVE it there. The
    // destination must be on the SAME server, which main enforces. A remote
    // IMAGE is additionally offered to the chat box: main reads its bytes over
    // the cached SFTP session (axle:readImageFile), so the attachment path is
    // the same one a local image takes.
    makeDraggable(
      row,
      nameEl,
      'ssh://' + server + joinRemotePath(basePath, name),
      isImageFileName(name)
    );

    // A single click selects this remote file; its name reaches the chat box
    // through the row's own copy button, exactly like a LOCAL file row, so no
    // click is ever held back waiting for a possible second one.
    row.title = 'Click to select, then use its actions to copy, view or edit';

    // There is NO right-click menu for remote entries either: selecting the row
    // reveals the copy / view / edit buttons at its right edge, and the same
    // canViewFile / canEditFile verdicts decide which of them appear. A
    // right-click is therefore inert.

    container.appendChild(row);
  }

  // Restore previously-expanded remote sub-directories: re-open them and re-list
  // their content so a poll-driven re-render refreshes the current remote
  // directory AND all of its expanded sub-directories, while collapsed ones stay
  // untouched.
  for (const fr of remoteFolderRows) {
    if (expandedDirs.has(dirKey('remote', fr.childPath, server))) {
      fr.reveal();
    }
  }

  return basePath;
}

/**
 * Toggle between the file listing and the GIT VIEW of the current directory.
 *
 * One click shows the git view, another returns to the listing, so the toolbar
 * button behaves like a switch instead of a one-way door. Whether the view is
 * open is read from the DOM (the git view's own .git-view root) rather than from
 * a flag: the view's back button calls loadRoot() too, so the DOM is the only
 * state both paths are guaranteed to keep in step.
 *
 * Showing the view tears the listing down FIRST (clearDirTracking stops the poll
 * loop and drops the registry, expansion flags, cached signatures and
 * selection), so the background loop cannot repaint rows into a body that now
 * belongs to the git view. Going back calls loadRoot(), which rebuilds the
 * listing from scratch exactly as a working-directory change would.
 *
 * Only the BODY is replaced: the path row, the toolbar and the tab chrome stay
 * put, so the current directory is still shown while the view is open and the
 * switch is always one click away.
 */
function toggleGitView(): void {
  if (!bodyEl) {
    return;
  }

  // Already showing the git view: the same button switches back to the listing.
  if (bodyEl.querySelector('.git-view')) {
    void loadRoot();
    return;
  }

  clearDirTracking();
  bodyEl.innerHTML = '';

  showGitView({
    container: bodyEl,
    dir: displayedPath,
    modelName: currentModelName ?? undefined,
    onClose: () => {
      void loadRoot();
    },
  });
}

/** Resolve and render the current working directory listing. */
async function loadRoot(): Promise<void> {
  if (!bodyEl) return;

  const token = ++loadToken;

  // A (re)load reflects a new working directory: drop the previous directory's
  // registry, expansion state and OS watchers before listing the new one.
  clearDirTracking();

  bodyEl.innerHTML = '';

  const axle = getAxle();
  if (!axle || typeof axle.getWorkingDirInfo !== 'function') {
    setDisplayedPath('');
    showHint('File listing is unavailable: the application bridge is not ready.');
    return;
  }

  let info:
    | { kind: 'local'; path: string }
    | { kind: 'remote'; serverName: string; path: string }
    | null = null;
  try {
    info = await axle.getWorkingDirInfo(currentModelName ?? undefined);
  } catch (e) {
    console.error('[filesTab] getWorkingDirInfo failed:', e);
    info = null;
  }

  // A newer load started while we awaited; drop this stale result.
  if (token !== loadToken) return;

  if (!info) {
    setDisplayedPath('');
    showHint('Unable to resolve the current working directory.');
    return;
  }

  if (info.kind === 'remote') {
    // Remote working directory: list its FOLDERS via the listRemoteDir bridge.
    // Remote hosts are Linux-like, so a '/' path browses from the root.
    rootPath = '';
    remoteServerName = info.serverName;
    // Remember what the listing shows: new entries are created inside the
    // resolved remote directory and the toolbar is enabled from this state.
    currentKind = 'remote';
    currentRemoteDir = info.path || '';

    if (!axle || typeof axle.listRemoteDir !== 'function') {
      currentRemoteDir = '';
      updateActionButtons();
      setDisplayedPath('ssh://' + info.serverName + info.path);
      showHint('Remote listing is unavailable: the application bridge is not ready.');
      return;
    }

    const resolved = await renderRemoteDir(bodyEl, info.serverName, info.path || '');
    // Drop the result if a newer load started while we awaited.
    if (token !== loadToken) return;

    // New entries are created inside the RESOLVED directory (the server may
    // have expanded '~' or a relative path), so track it now.
    currentRemoteDir = resolved;
    updateActionButtons();

    // Show the resolved remote path in the editable path box.
    setDisplayedPath('ssh://' + info.serverName + resolved);
    return;
  }

  // Local working directory: list folders AND files via the listEntries bridge.
  remoteServerName = '';
  rootPath = info.path || '';
  // New entries are created inside this directory and the toolbar is enabled
  // from this state, so record it before the listing is drawn.
  currentKind = 'local';
  currentRemoteDir = '';
  setDisplayedPath(rootPath);
  updateActionButtons();

  if (!rootPath) {
    showHint('No working directory set.');
    return;
  }

  await renderDir(bodyEl, rootPath);
  // A newer load started while the listing was being painted: leave the
  // toolbar state to that newer load.
  if (token !== loadToken) return;
  updateActionButtons();
}

/**
 * Re-render the listing that is currently on screen WITHOUT dropping the tracked
 * directories, so every folder the user has expanded STAYS expanded.
 *
 * loadRoot() / refreshFiles() reset the tracking on purpose: they are meant for a
 * NEW working directory, where the previous expansion state is meaningless. An
 * action that only adds or copies an entry INSIDE the directory being displayed
 * (Paste, New File, New Folder) must not do that - dropping the state collapses
 * every expanded sub-folder, which also hides the entry that was just created or
 * pasted. Here the same root is simply listed again: renderDir /
 * renderRemoteDir re-open the folders still recorded in expandedDirs.
 */
async function refreshListingInPlace(): Promise<void> {
  if (!bodyEl) return;
  if (currentKind === 'remote') {
    if (!remoteServerName) return;
    await renderRemoteDir(bodyEl, remoteServerName, currentRemoteDir);
  } else if (currentKind === 'local') {
    if (!rootPath) return;
    await renderDir(bodyEl, rootPath);
  }
  updateActionButtons();
}

/**
 * Record `location.dir` as expanded so the next listing paint OPENS it and lists
 * its children.
 *
 * Used after Paste so an entry copied into a folder that had never been expanded
 * is immediately visible: while restoring the tree, renderDir /
 * renderRemoteDir expand every folder still recorded in expandedDirs instead of
 * leaving the destination collapsed and hiding the new entry.
 */
function ensureExpanded(location: { dir: string; remote: boolean; server: string }): void {
  if (!location.dir) return;
  expandedDirs.add(
    location.remote
      ? dirKey('remote', location.dir, location.server)
      : dirKey('local', location.dir)
  );
}

// ---- Highlighting a freshly created entry ----
//
// A file that was just created (New File, Paste, a file dropped in by a skill,
// or a chat message saved from the log) must be REVEALED in the listing: the
// folders leading to it expanded, the listing repainted, the row selected and
// scrolled into view. The entry is addressed by its PATH, because that is all
// the creator knows.

/** An entry path resolved into its location (directory + name). */
interface EntryLocation {
  /** 'local' for a filesystem path, 'remote' for an ssh:// path. */
  kind: 'local' | 'remote';
  /** Remote server name (remote entries only, empty for local ones). */
  server: string;
  /** Directory holding the entry, as the listing bridge expects it. */
  dir: string;
  /** The entry's own name, without any path part. */
  name: string;
  /** The full path exactly as it was handed in (no trailing separator). */
  path: string;
}

/**
 * Split a full entry path into its directory and name, for LOCAL paths and for
 * 'ssh://<server>/...' remote paths alike. Returns null when the path has no
 * usable entry name, so a caller can simply skip the reveal.
 */
function splitEntryPath(rawPath: string): EntryLocation | null {
  if (!rawPath) return null;
  const trimmed = rawPath.replace(/[\\/]+$/, '');
  if (!trimmed) return null;

  if (trimmed.indexOf('ssh://') === 0) {
    const withoutScheme = trimmed.slice('ssh://'.length);
    const serverEnd = withoutScheme.indexOf('/');
    if (serverEnd <= 0) return null;
    const server = withoutScheme.slice(0, serverEnd);
    const remotePath = withoutScheme.slice(serverEnd);
    const nameCut = remotePath.lastIndexOf('/');
    const name = remotePath.slice(nameCut + 1);
    if (!name) return null;
    const dir = remotePath.slice(0, nameCut) || '/';
    return { kind: 'remote', server, dir, name, path: trimmed };
  }

  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (cut < 0) return null;
  const name = trimmed.slice(cut + 1);
  if (!name) return null;
  const dir = trimmed.slice(0, cut) || '/';
  return { kind: 'local', server: '', dir, name, path: trimmed };
}

/**
 * True when `dir` is `root` itself or lives somewhere below it. Windows-style
 * paths (backslash or a drive letter) are compared case-insensitively, exactly
 * like relativeToRoot does, so a drive letter typed in another case still
 * matches the root the listing was rendered for.
 */
function pathWithinRoot(root: string, dir: string): boolean {
  const fold = root.includes('\\') || /^[a-zA-Z]:/.test(root);
  const normRoot = normalizeDirPath(fold ? root.toLowerCase() : root);
  const normDir = normalizeDirPath(fold ? dir.toLowerCase() : dir);
  if (!normRoot || !normDir) return false;
  if (normDir === normRoot) return true;
  return normDir.startsWith(normRoot + '/');
}

/**
 * The directories between `root` (exclusive) and `dir` (inclusive), built with
 * `root`'s own separator so every entry matches the path renderDir joins.
 *
 * Those are exactly the folders that must be recorded as expanded for the next
 * repaint to render the entry's row; an empty list means the entry sits directly
 * in the root, whose children are always painted.
 */
function ancestorDirsFor(root: string, dir: string): string[] {
  const normRoot = normalizeDirPath(root);
  const normDir = normalizeDirPath(dir);
  if (!normRoot || !normDir) return [];
  if (!pathWithinRoot(root, dir)) return [];
  if (normDir === normRoot) return [];

  const sep = root.includes('\\') ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  const suffix = normDir.slice(normRoot.length + 1);
  const result: string[] = [];
  let current = base;
  for (const segment of suffix.split('/')) {
    if (!segment) continue;
    current = current + sep + segment;
    result.push(current);
  }
  return result;
}

/** Resolve after `ms` milliseconds (used while waiting for a repaint to settle). */
function sleepMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * Reveal and SELECT the entry at `filePath` in the listing, returning true once
 * its row is on screen.
 *
 * The folders leading to the entry are recorded as expanded, the listing is
 * repainted in place (keeping every other expanded folder open) and the row is
 * selected - restoreSelectedRow re-applies the highlight, rebuilds the action
 * strip and scrolls the row into view as soon as the repaint builds it.
 *
 * Only an entry inside the directory currently shown can be revealed: a file
 * created somewhere else (another folder, another server) leaves the listing
 * untouched and reports false instead of silently switching the view.
 */
export async function highlightFile(filePath: string): Promise<boolean> {
  if (!bodyEl) return false;
  const target = splitEntryPath(filePath);
  if (!target) return false;

  // Which directory is on screen, and does the entry live inside it?
  let root = '';
  if (target.kind === 'remote') {
    if (currentKind !== 'remote') return false;
    if (remoteServerName && target.server && target.server !== remoteServerName) return false;
    root = currentRemoteDir;
  } else {
    if (currentKind !== 'local') return false;
    root = rootPath;
  }
  if (!root || !pathWithinRoot(root, target.dir)) return false;

  // Open every folder on the way down, so the repaint below renders the row.
  for (const ancestor of ancestorDirsFor(root, target.dir)) {
    expandedDirs.add(
      target.kind === 'remote'
        ? dirKey('remote', ancestor, target.server)
        : dirKey('local', ancestor)
    );
  }
  startPolling();

  // Select the entry by KEY before the repaint: restoreSelectedRow compares
  // against it while building the rows, so the highlight lands on the new row
  // and not on whatever was selected before.
  const key = fileKey(target.dir, target.name);
  selectedFileKey = key;
  selectedRowEl = null;
  selectedEntry = {
    dir: target.dir,
    name: target.name,
    type: 'file',
    remote: target.kind === 'remote',
    server: target.kind === 'remote' ? target.server : undefined,
    path: target.path,
  };
  pendingScrollKey = key;

  await refreshListingInPlace();

  // A folder on the way down is listed ASYNCHRONOUSLY by the repaint (renderDir
  // re-lists every still-expanded folder), so the row may appear a few ticks
  // later. Wait for it, bounded, then give up rather than leaving a pending
  // scroll armed for some unrelated future repaint.
  const deadline = Date.now() + 2000;
  while (pendingScrollKey === key && Date.now() < deadline) {
    await sleepMs(50);
  }
  if (pendingScrollKey === key) {
    pendingScrollKey = null;
    return false;
  }

  // The row was centered while it was being built, but folders are listed
  // asynchronously, so rows of an earlier sibling folder can still be inserted
  // ABOVE it afterwards and push it off-center. Center it once more now that
  // the tree has settled; a row already in the middle does not move.
  if (selectedRowEl) {
    scrollRowIntoView(selectedRowEl);
  }
  return true;
}

/**
 * Turn the Files tab's path box into its file SEARCH (the Ctrl+P gesture while
 * this tab is the one on screen).
 *
 * Returns FALSE when the box is not really painted - the tab is not the active
 * dock tab, the dock is collapsed, or the card was never built - so the caller
 * can fall through to the next Ctrl+P meaning instead of swallowing the
 * shortcut for nothing.
 */
export function enterFilesTabSearch(): boolean {
  if (!pathBox) return false;
  const el = pathBox.el;
  if (!el.isConnected) return false;
  if (el.getClientRects().length === 0) return false;
  pathBox.enterSearch();
  return true;
}

/**
 * Open a file picked out of a SEARCH RESULT, exactly like the row's own
 * Edit/View action: an editable file opens in an editor tab of the view space,
 * anything else in a read-only tab, and the entry is highlighted in the listing
 * so the user can see where it lives.
 *
 * The highlight is best-effort: a match can sit outside the directory the tab
 * currently shows (the search runs against the model's working directory), in
 * which case there is nothing to reveal but the file still opens.
 */
export async function openFileAtPath(filePath: string): Promise<void> {
  if (!filePath) return;
  // AWAITED: the Files tab is revealed and the entry highlighted FIRST, and
  // only then does the view space open the file - the same order as clicking
  // the file in the listing by hand.
  try {
    await highlightFile(filePath);
  } catch (e) {
    console.error('[filesTab] highlight failed for the search result', filePath, e);
  }

  const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  const fileName = cut >= 0 ? filePath.slice(cut + 1) : filePath;
  if (!fileName) return;

  const remote = filePath.indexOf('ssh://') === 0;
  const axle = getAxle();
  const modelName = currentModelName ?? undefined;

  // Editable first: a picked source file should open where it can be typed in,
  // the way the row's Edit button does.
  if (axle && typeof axle.canEditFile === 'function') {
    try {
      const verdict = await axle.canEditFile(filePath, modelName);
      if (verdict && verdict.editable) {
        await startEditFile(filePath, fileName, true, remote);
        return;
      }
    } catch (e) {
      console.error('[filesTab] canEditFile failed for the search result', filePath, e);
    }
  }

  if (!axle || typeof axle.canViewFile !== 'function') return;
  try {
    const preview = await axle.canViewFile(filePath, modelName);
    if (!preview || !preview.viewable) return;
    const kind = (preview.kind || '') as 'image' | 'text' | '';
    await startViewFile(filePath, fileName, true, kind);
  } catch (e) {
    console.error('[filesTab] canViewFile failed for the search result', filePath, e);
  }
}

/**
 * Commit a user-typed path from the editable box: hand it to the renderer's
 * typed-path handler, which VERIFIES it and, only when valid, changes the
 * active model's working directory. On success the box keeps the typed value
 * (the renderer then refreshes the listing); on failure the box reverts to the
 * last shown directory and flashes an invalid state.
 */
async function commitTypedPath(typed: string): Promise<boolean> {
  const value = (typed ?? '').trim();

  // Nothing typed, or unchanged from what is already shown: nothing to do.
  if (!value || value === displayedPath) return true;

  // Renderer handler not registered yet: cannot verify/apply.
  if (!setDirHandler) return false;

  let ok = false;
  try {
    ok = await setDirHandler(value);
  } catch (e) {
    console.error('[filesTab] change dir failed:', e);
    ok = false;
  }

  if (ok) {
    // The renderer reloads the listing (refreshFiles) and that will set the box
    // to the new directory; reflect it immediately for responsiveness too.
    setDisplayedPath(value);
  }
  return ok;
}

/**
 * Build the 'Files' dock tab content inside ctx.container and return its
 * lifecycle instance. Called once by the dock when the tab is first opened.
 *
 * The markup mirrors the 'Change Dir' dialog's card (see workingDir.css): a
 * .files-card holds a header, a path row (the '...' Change Dir button plus an
 * EDITABLE current-dir box) and a scrollable list.
 */
// ---- '\u2026' (More actions) button + hover toolbar -----------------------
//
// The path row is kept short: the ONLY control on it is the '\u2026' (More
// actions) button at its right end. Every other action of the tab - Refresh,
// New file, New folder, the git-view toggle, Copy, Paste, Rename and Delete -
// lives in a toolbar that drops down directly UNDER the path row while the
// pointer rests on that button (or when it is clicked, which pins the bar open).
//
// The SAME button elements are MOVED into the bar (appendChild re-parents a
// node), so their click handlers and their enabled/disabled state - driven by
// updateActionButtons - keep working exactly as before, and the Ctrl+C / Ctrl+V
// shortcuts are untouched. Delete keeps its own confirmation prompt; only its
// PLACEMENT changed, never what it does.

/** The '\u2026' (More actions) button - the ONLY button left on the path row. */
let miscButtonEl: HTMLButtonElement | null = null;

// ---- Hover toolbar under the path row ------------------------------------
//
// The path row now holds just the path box and the '\u2026' (More actions)
// button. The buttons that used to sit beside the path box - Refresh, New
// file, New folder and the git-view toggle - are collected in a toolbar that
// drops down directly UNDER the path row while the pointer rests on the More
// actions button (or travels from it onto the toolbar itself).
//
// The toolbar shows the SAME button elements the view builds, so
// updateActionButtons keeps driving their enabled/disabled state exactly as
// before - nothing about the actions themselves changed, only where they sit.

/** The buttons shown in the hover toolbar, in left-to-right order. */
let toolbarButtons: HTMLButtonElement[] = [];

/** The single open hover toolbar, if any. */
let pathToolbarEl: HTMLElement | null = null;

/** Teardown callbacks for the open toolbar's dismiss listeners. */
let pathToolbarDismissers: Array<() => void> = [];

/** Pending 'hide' timer, so the pointer can cross from button to toolbar. */
let pathToolbarHideTimer: number | null = null;

/** The path row the toolbar drops out of (the anchor for its coordinates). */
let pathRowEl: HTMLElement | null = null;

/**
 * True while the toolbar was opened by a CLICK on the More-actions button.
 * A pinned toolbar does not hide when the pointer leaves it, so it can be used
 * with the keyboard or a slow pointer; hovering only ever opens it transiently.
 */
let pathToolbarPinned = false;

// ---- Hover toolbar under the path row ------------------------------------

/** Cancel a pending hide, so the pointer can travel from the button to the bar. */
function cancelPathToolbarHide(): void {
  if (pathToolbarHideTimer !== null) {
    window.clearTimeout(pathToolbarHideTimer);
    pathToolbarHideTimer = null;
  }
}

/** Hide the toolbar after a short grace period (a hover menu, not a click popup). */
function schedulePathToolbarHide(): void {
  // A toolbar opened by a CLICK stays up until something dismisses it, so
  // leaving the bar with the pointer never closes it behind the user's back.
  if (pathToolbarPinned) return;
  cancelPathToolbarHide();
  pathToolbarHideTimer = window.setTimeout(() => {
    pathToolbarHideTimer = null;
    closePathToolbar();
  }, 220);
}

/** Close the hover toolbar (if open) and detach every dismiss listener. */
function closePathToolbar(): void {
  cancelPathToolbarHide();
  for (const off of pathToolbarDismissers) {
    try {
      off();
    } catch {
      // Already removed; nothing to do.
    }
  }
  pathToolbarDismissers = [];
  pathToolbarPinned = false;
  if (pathToolbarEl) {
    pathToolbarEl.remove();
    pathToolbarEl = null;
  }
}

/**
 * Toggle the toolbar from a CLICK on the More-actions button: the first click
 * pins it open (so it survives the pointer leaving), the second closes it.
 */
function togglePathToolbar(): void {
  if (pathToolbarEl) {
    closePathToolbar();
    return;
  }
  openPathToolbar();
  pathToolbarPinned = true;
  cancelPathToolbarHide();
}

/**
 * Show the hover toolbar directly UNDER the path row.
 *
 * The bar is a single horizontal row of the view's own buttons (Refresh first,
 * then New file, New folder and the git-view toggle), so every handler and
 * every enabled/disabled flag set by updateActionButtons keeps working
 * untouched - the elements are re-parented, never recreated.
 *
 * It keeps its CONTENT width (it is deliberately NOT stretched across the row)
 * and is RIGHT-aligned with the '\u2026' (More actions) button it drops out of:
 * the bar's right edge sits on the button's right edge, just under the path
 * row. A bar wider than the available space slides left instead of hanging off
 * the card.
 */
function openPathToolbar(): void {
  if (!cardEl) return;
  if (pathToolbarEl) {
    cancelPathToolbarHide();
    return;
  }

  // Only one popup may be open at a time.
  closeFileContextMenu();

  const bar = document.createElement('div');
  bar.className = 'files-path-toolbar';

  for (const btn of toolbarButtons) {
    btn.style.flex = '0 0 auto';
    btn.style.margin = '0';
    bar.appendChild(btn);
  }

  cardEl.appendChild(bar);
  pathToolbarEl = bar;

  // Anchor under the '\u2026' (More actions) button and RIGHT-ALIGN with it: the
  // bar keeps its content width (width: max-content in workingDir.css, so no
  // inline width is written) and its right edge lands on the button's right
  // edge, which is the row's right edge too. The left offset is derived from
  // the bar's own measured width, then clamped so a wide bar can never hang off
  // the card - it slides left instead.
  const rect = cardEl.getBoundingClientRect();
  const anchor = miscButtonEl?.getBoundingClientRect() || pathRowEl?.getBoundingClientRect();
  const barW = bar.offsetWidth;
  const barH = bar.offsetHeight;
  let left = anchor ? anchor.right - rect.left - barW : rect.width - barW - 4;
  if (left + barW > rect.width - 4) left = rect.width - barW - 4;
  if (left < 4) left = 4;
  let top = anchor ? anchor.bottom - rect.top + 4 : 4;
  if (top + barH > rect.height - 4) top = Math.max(4, rect.height - barH - 4);
  bar.style.left = Math.round(left) + 'px';
  bar.style.top = Math.round(top) + 'px';

  // A hover menu: leaving the bar (and the button) hides it again.
  bar.addEventListener('mouseenter', () => cancelPathToolbarHide());
  bar.addEventListener('mouseleave', () => schedulePathToolbarHide());
  // Running one of the actions closes the bar again, so the listing returns
  // to its normal height.
  bar.addEventListener('click', () => closePathToolbar());

  pathToolbarDismissers.push(
    onCtx(
      document,
      'mousedown',
      (e: Event) => {
        const target = e.target as Node | null;
        if (target && (bar.contains(target) || miscButtonEl?.contains(target))) return;
        closePathToolbar();
      },
      true
    )
  );
  pathToolbarDismissers.push(
    onCtx(
      window,
      'keydown',
      (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') {
          e.preventDefault();
          closePathToolbar();
        }
      },
      true
    )
  );
  pathToolbarDismissers.push(onCtx(document, 'scroll', () => closePathToolbar(), true));
  pathToolbarDismissers.push(onCtx(window, 'resize', () => closePathToolbar(), false));
  pathToolbarDismissers.push(onCtx(window, 'blur', () => closePathToolbar(), false));
}

/**
 * Handlers behind the command-line button that sits LEFT of the Change Dir one.
 *
 * The button is a TOGGLE: the first click opens the command line, the next one
 * puts it away again (see toggleCmdLine). Both halves are registered by
 * src/renderer.ts, which owns the view space: this module only forwards the
 * request and never imports the view space (which would import the files tab
 * back through its own path box).
 */
let cmdOpenHandler: (() => void) | null = null;
let cmdCloseHandler: (() => void) | null = null;

/** True while the command line the button opened is on screen. */
let cmdLineOpen = false;

/** The command-line button of the CURRENT view, so its glyph can be repainted. */
let cmdLineBtn: HTMLButtonElement | null = null;

/**
 * Register the handler behind the '<<' (Open command line) button.
 *
 * Optional on purpose: without a handler the button is a harmless no-op, which
 * is exactly how every other renderer-supplied action in this tab behaves
 * (see setFilesChangeDirHandler / setFilesSetDirHandler).
 */
export function setFilesCmdOpenHandler(handler: () => void): void {
  cmdOpenHandler = handler;
}

/** Register the CLOSE half of the command-line toggle (see toggleCmdLine). */
export function setFilesCmdCloseHandler(handler: () => void): void {
  cmdCloseHandler = handler;
}

/**
 * Tell the Files tab whether the command line is on screen.
 *
 * Called by src/renderer.ts from the view space's state notification, so the
 * button stays in step even when the command line is closed SOMEWHERE ELSE -
 * the view-space header's x, its mode toggle, a working-directory change or
 * the last terminal tab being closed. Passing false puts the '<<' glyph back.
 */
export function setFilesCmdLineOpen(open: boolean): void {
  cmdLineOpen = open;
  paintCmdLineButton();
}

/**
 * Repaint the command-line button for the current state: '<<' while the command
 * line is closed (a click opens it), '>>' while it is open (a click puts it
 * away). Everything else about the button - class, size, hover - is untouched.
 */
function paintCmdLineButton(): void {
  const btn = cmdLineBtn;
  if (!btn) return;
  btn.innerHTML =
    '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" ' +
    'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    (cmdLineOpen ? CMD_CLOSE_ICON_PATH : CMD_OPEN_ICON_PATH) +
    '</svg>';
  const label = cmdLineOpen
    ? 'Close the command line'
    : 'Open the command line in the view space';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-pressed', cmdLineOpen ? 'true' : 'false');
  btn.classList.toggle('active', cmdLineOpen);
}

/**
 * Click handler of the command-line button: open while closed, close while open.
 *
 * The state is read from the view space's notification (setFilesCmdLineOpen),
 * so the button acts on what is actually on screen rather than on a local guess
 * that would go stale the moment the view space was closed by something else.
 */
function toggleCmdLine(): void {
  if (cmdLineOpen) {
    if (cmdCloseHandler) {
      cmdCloseHandler();
    }
    return;
  }
  if (cmdOpenHandler) {
    cmdOpenHandler();
  }
}

/**
 * The '<<' glyph of the Open command line button: two chevrons pointing left.
 *
 * A PATH FRAGMENT, not a complete <svg>, because the Files tab's buttons (this
 * one and Change Dir next to it) share ONE 18x18 inline shell with a 1.4 stroke
 * and round joins - see the buttons built in buildFilesView. Keeping the shell
 * identical is what makes the new button sit flush with the Change Dir button
 * (FILE_MORE_ACTIONS_ICON_PATH) it is placed beside.
 */
const CMD_OPEN_ICON_PATH =
  '<path d="M7.2 3.6 3.6 8l3.6 4.4"/>' +
  '<path d="M11.6 3.6 8 8l3.6 4.4"/>';

/**
 * The '>>' glyph shown while the command line is OPEN - the exact mirror of
 * CMD_OPEN_ICON_PATH, so the button reads as a toggle: chevrons pointing OUT
 * (towards the view space) while the command line is closed, chevrons pointing
 * BACK while it is open and a click puts it away again.
 */
const CMD_CLOSE_ICON_PATH =
  '<path d="M8.8 3.6 12.4 8l-3.6 4.4"/>' +
  '<path d="M4.4 3.6 8 8l-3.6 4.4"/>';

export function buildFilesView(ctx: RightTabContext): RightTabInstance {
  const root = document.createElement('div');
  root.className = 'files-card';

  // Remember the card: the hover toolbar that drops out of the '\u2026' (More
  // actions) button is positioned against it, so the card is the containing
  // block for that bar. There is no right-click file menu any more - a selected
  // row carries its own copy / view / edit buttons. closeFileContextMenu is
  // kept only so the listing teardown and the dialogs can drop any stale
  // dismissers.
  cardEl = root;

  const body = document.createElement('div');
  body.className = 'files-card-body';

  // Path row: the '...' (Change Dir) button on the LEFT of the current-dir
  // box. The button opens the folder chooser through the renderer-supplied
  // handler (setFilesChangeDirHandler); without one it is a harmless no-op.
  const pathRow = document.createElement('div');
  pathRow.className = 'files-card-pathrow';
  // Remember the row: the hover toolbar drops out directly underneath it.
  pathRowEl = pathRow;

  const changeDirBtn = document.createElement('button');
  changeDirBtn.className = 'files-change-dir';
  // Drawn with an 18x18 inline SVG (the three-dot FILE_MORE_ACTIONS_ICON_PATH
  // glyph) instead of the old '...' text: a text ellipsis rendered at the
  // button's font-size sat small and low beside the neighbouring icons, so it
  // now uses the identical 18x18 SVG box the rest of the row uses. The inline
  // flex centring keeps the SVG exactly where the '\u2026' character used to sit.
  changeDirBtn.style.display = 'inline-flex';
  changeDirBtn.style.alignItems = 'center';
  changeDirBtn.style.justifyContent = 'center';
  changeDirBtn.innerHTML =
    '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" ' +
    'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" ' +
    'stroke-linejoin="round" aria-hidden="true">' +
    FILE_MORE_ACTIONS_ICON_PATH +
    '</svg>';
  changeDirBtn.title = 'Change the working directory';
  changeDirBtn.addEventListener('click', () => {
    if (changeDirHandler) changeDirHandler();
  });

  // '<<' (Open command line) button, immediately LEFT of the Change Dir button.
  //
  // It reuses the Change Dir button's class so the two are pixel-identical in
  // size, colour, hover state and hit area - only the glyph and the title
  // differ - and the extra files-cmd-open class exists purely so the stylesheet
  // can target this button on its own if it ever needs to.
  //
  // The button TOGGLES the view space's COMMAND-LINE face: the first click
  // opens it, the next one puts it away (the handlers are registered by
  // src/renderer.ts through setFilesCmdOpenHandler / setFilesCmdCloseHandler).
  // Placing it here is deliberate: the command line runs in the working
  // directory this row shows, so the two controls belong side by side.
  //
  // Its glyph is owned by paintCmdLineButton: '<<' while the command line is
  // closed, '>>' while it is open, so the icon itself shows what the next click
  // will do. cmdLineBtn is remembered for that repaint.
  const cmdOpenBtn = document.createElement('button');
  cmdOpenBtn.className = 'files-change-dir files-cmd-open';
  cmdOpenBtn.style.display = 'inline-flex';
  cmdOpenBtn.style.alignItems = 'center';
  cmdOpenBtn.style.justifyContent = 'center';
  cmdLineBtn = cmdOpenBtn;
  paintCmdLineButton();
  cmdOpenBtn.addEventListener('click', () => toggleCmdLine());
  pathRow.appendChild(cmdOpenBtn);

  pathRow.appendChild(changeDirBtn);

  // Editable current-dir box: the user can type a directory and press Enter.
  //
  // This is the SHARED searchable path box (src/pathBox.ts) in its
  // EDITABLE-PATH variant, so the Files tab carries the SAME control the view
  // space and the viewers mount: the field is the directory, and the magnifier
  // pinned inside it on the right turns that very field into a FILE SEARCH.
  // The box owns the key handling (Enter commits, Escape restores, the
  // magnifier does not commit), and a picked match opens the file in the view
  // space exactly like the row's own Edit/View action.
  pathBox = buildPathBox({
    path: displayedPath,
    editablePath: true,
    className: 'path-box-files',
    // Search the directory the tab is SHOWING (local path or ssh:// label),
    // which is what the user is looking at, not the model's default cwd.
    searchBaseDir: () => displayedPath,
    onPathCommit: (typed: string) => commitTypedPath(typed),
    // openFileAtPath is a hoisted declaration in this module: a match picked
    // from the box opens and highlights exactly like a row's Edit/View action.
    onPick: (filePath: string) => openFileAtPath(filePath),
    parent: pathRow
  });
  pathInputEl = pathBox.el.querySelector('.path-box-input') as HTMLInputElement | null;
  if (pathInputEl) {
    pathInputEl.title = displayedPath;
  }

  body.appendChild(pathRow);
  const refreshBtn = document.createElement('button');
  refreshBtn.className = 'files-refresh';
  refreshBtn.textContent = '\u21bb';
  refreshBtn.title = 'Reload the listing (F5)';
  refreshBtn.addEventListener('click', () => void loadRoot());
  // Refresh opens the hover toolbar: it is pushed FIRST, so the bar always
  // reads [refresh] [new file] [new folder] [git view].
  toolbarButtons = [refreshBtn];
  // The Refresh button does NOT sit on the path row any more. The row keeps
  // only the path box and the '\u2026' (More actions) button, and Refresh is the
  // FIRST entry of the toolbar that drops down when that button is hovered (see
  // openPathToolbar below). Building the view starts a fresh button list, and
  // Refresh is pushed first so the bar always opens with it on the left.

  // ---- File actions (they follow Refresh in the hover toolbar) ----
  //
  // New File / New Folder create entries inside the directory currently shown.
  // There is no text box for them: the name is asked for in an inline modal,
  // because window.prompt() does not exist in Electron. Rename still acts on the
  // SELECTED row, so it stays disabled until something is selected, and Copy /
  // Paste / Rename / Delete ride at the RIGHT end of the same hover toolbar.
  // All of them reuse the .files-refresh class so they look exactly like
  // Refresh, and every one of them works for LOCAL and REMOTE listings alike:
  // the renderer only builds the path, main does the work (over the cached SSH
  // connection for ssh:// targets).
  // `mount = false` builds the button WITHOUT pushing it into the automatic
  // toolbar list, so the caller can place it explicitly (which is how the
  // selection actions end up AFTER the directory actions). The button is
  // otherwise identical: same class, same icon markup, same click handler.
  const makeActionButton = (
    iconPath: string,
    title: string,
    onClick: () => void,
    mount = true
  ): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.className = 'files-refresh';
    btn.title = title;
    // The shared class centres a single text glyph; an inline SVG needs flex
    // centring as well so the icon sits exactly where the \u21bb does.
    btn.style.display = 'inline-flex';
    btn.style.alignItems = 'center';
    btn.style.justifyContent = 'center';
    // The icons are drawn at 18px so their box matches the neighbouring
    // Refresh glyph (font-size: 18px on .files-refresh, workingDir.css). At
    // 14px they looked undersized beside it. The 16x16 viewBox scales cleanly,
    // and 28 - 18 still leaves 5px of padding per side inside the button.
    btn.innerHTML =
      '<svg viewBox="0 0 16 16" width="18" height="18" fill="none" ' +
      'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" ' +
      'stroke-linejoin="round" aria-hidden="true">' +
      iconPath +
      '</svg>';
    btn.addEventListener('click', () => onClick());
    // A mounted button does NOT go onto the path row any more: it joins the
    // hover toolbar that drops down from the '\u2026' (More actions) button,
    // in creation order, so the bar reads left to right exactly as the row used
    // to. A detached button (mount = false) is pushed into that same list by
    // the caller (see toolbarButtons.push below) - which is how the selection
    // actions keep their place at the RIGHT end of the bar instead of the
    // middle of the directory actions.
    if (mount) toolbarButtons.push(btn);
    return btn;
  };

  const newFileBtn = makeActionButton(
    // A page with a '+' in its corner.
    FILE_NEW_ICON_PATH,
    'New file in this directory',
    () => void createEntry('file')
  );

  const newFolderBtn = makeActionButton(
    // A folder with a '+' inside.
    FILE_NEW_FOLDER_ICON_PATH,
    'New folder in this directory',
    () => void createEntry('folder')
  );

  // Copy rides in the hover toolbar, at the RIGHT end after the directory
  // actions, so mount = false keeps it out of the automatic list and the
  // toolbarButtons.push below places it there explicitly.
  const copyFileBtn = makeActionButton(
    // Two overlapping pages.
    FILE_COPY_ICON_PATH,
    'Copy the selected file or folder',
    () => void copySelectedEntry(),
    // Placed in the toolbar explicitly further down.
    false
  );

  // Paste pairs with Copy at the right end of the hover toolbar, so it is
  // created detached (mount = false) and pushed there explicitly below. It
  // creates a copy of what Copy last captured INSIDE the
  // directory on screen, so the same pair of buttons works for every
  // combination: within one folder, across folders, and between a local
  // directory and a server (local -> remote and remote -> local). An existing
  // entry is never overwritten; main stores the copy under the next free name.
  // Disabled until something has been copied (updateActionButtons).
  const pasteBtn = makeActionButton(
    // A clipboard: the clip tab plus the board beneath it.
    FILE_PASTE_ICON_PATH,
    'Paste the copied file or folder here',
    () => void pasteClipboard(),
    // Placed in the toolbar explicitly further down.
    false
  );

  // Rename rides in the hover toolbar next to Copy and Paste: it acts on the
  // SELECTED entry and only changes its name inside the directory it already
  // lives in, so the same button renames LOCAL and REMOTE entries (the
  // copy/delete fallback covers ssh:// targets through the cached connection as
  // well). Disabled until something is selected (updateActionButtons).
  // mount = false keeps it detached; the toolbarButtons.push below places the
  // SAME element, so its pencil icon, its handler and the disabled state are
  // all unchanged.
  const renameBtn = makeActionButton(
    // A pencil: the classic rename affordance.
    FILE_RENAME_ICON_PATH,
    'Rename the selected file or folder',
    () => void renameSelectedEntry(),
    // Placed in the toolbar explicitly further down.
    false
  );

  // Git view button: the LAST of the directory actions in the hover toolbar,
  // just before the selection actions (Copy / Paste / Rename / Delete).
  // It is a SWITCH - one click swaps the LISTING for the git view of the current
  // directory, another click brings the listing back - and it never changes
  // directory or selection. The view reports the changed files of the repository
  // it finds (see src/gitView.ts). The button is always enabled, like Refresh:
  // the view itself explains when git is missing or the directory is not a
  // repository.
  makeActionButton(
    // A branch: two dots on a fork, the usual git affordance.
    FILE_GIT_VIEW_ICON_PATH,
    'Toggle the git view of this directory',
    () => toggleGitView()
  );

  // Delete is the LAST entry of the hover toolbar, AFTER Copy, Paste and
  // Rename, so the destructive action stays furthest from the harmless ones.
  // mount = false keeps it detached; the toolbarButtons.push below places the
  // SAME element, so its bin icon, its deleteSelectedEntry handler and the
  // disabled state updateActionButtons gives it are all unchanged - including
  // the confirmation prompt it shows.
  const deleteBtn = makeActionButton(
    // A bin with a lid.
    FILE_DELETE_ICON_PATH,
    'Delete the selected file or folder',
    () => void deleteSelectedEntry(),
    // Placed in the toolbar explicitly further down.
    false
  );

  // The More-actions button is the LAST item on the path row - nothing sits to
  // its right - and it is the ONLY control left on the row besides the path box.
  // Hovering it drops the hover toolbar under the row (Refresh, New file, New
  // folder, git view, Copy, Paste, Rename, Delete); clicking it pins that bar
  // open and a second click closes it. The button is always enabled: the bar's
  // own buttons carry the enabled/disabled state (updateActionButtons keeps
  // acting on those very elements, so the bar always reflects the selection).
  //
  // The icon is BUILT BY makeActionButton, exactly like the New File, New
  // Folder, Copy, Rename and Delete icons, so it inherits the identical 18x18
  // inline-SVG box and the same flex centring. It is a DOUBLE DOWN CHEVRON
  // (FILE_DOUBLE_DOWN_ICON_PATH) rather than the old three-dot ellipsis: the
  // button no longer opens a sideways menu, it DROPS A BAR DOWN beneath the
  // row, and the chevron points that way. The glyph itself is the same
  // double-down geometry the conversation list uses for 'expand all'.
  // mount = false is REQUIRED here: the '\u2026' button is the ONE control that
  // stays ON the path row - it is the handle the hover toolbar drops out of, so
  // it must NOT be collected into toolbarButtons (a button living inside the bar
  // it opens could never be hovered, and the row would lose its only button).
  const miscBtn = makeActionButton(
    FILE_DOUBLE_DOWN_ICON_PATH,
    'More actions',
    // Clicking PINS the toolbar open (a second click closes it) instead of
    // swapping to a separate popup: the bar already lists every action, so a
    // second, shorter menu would only repeat a subset of it.
    () => togglePathToolbar(),
    false
  );
  // Put it back on the path row, after the path box.
  pathRow.appendChild(miscBtn);
  miscButtonEl = miscBtn;

  // The '\u2026' button is the ONLY control left on the path row, so it also
  // doubles as the handle for the hover toolbar: pointing at it drops the bar
  // (Refresh, New file, New folder, git view, Copy, Paste, Rename, Delete)
  // straight under the row. The bar escapes on a short timer so the pointer can
  // travel from the button onto the bar itself without it vanishing in between.
  // Clicking PINS the bar open (a second click closes it), which is what makes
  // it usable with a slow pointer or the keyboard.
  miscBtn.addEventListener('mouseenter', () => {
    openPathToolbar();
  });
  miscBtn.addEventListener('mouseleave', () => {
    schedulePathToolbarHide();
  });
  // No click listener here: the click handler passed to makeActionButton above
  // (togglePathToolbar) already pins or closes the bar, and a second listener
  // closing it would undo that pin on the very same click.

  // The four selection actions used to be reachable ONLY through the click
  // popup. They now ride at the right end of the same hover toolbar, after the
  // directory actions, so every action the Files tab owns is in one strip:
  //   [refresh] [new file] [new folder] [git view] [copy] [paste] [rename] [delete]
  // The elements are the very ones updateActionButtons drives, so Copy / Paste /
  // Rename / Delete keep enabling and disabling exactly as before, and the
  // destructive Delete stays LAST - furthest from the harmless actions.
  toolbarButtons.push(copyFileBtn, pasteBtn, renameBtn, deleteBtn);

  actionButtons = {
    newFile: newFileBtn,
    newFolder: newFolderBtn,
    copyFile: copyFileBtn,
    paste: pasteBtn,
    rename: renameBtn,
    deleteEntry: deleteBtn
  };
  // Nothing is selected and no directory is known yet: start disabled.
  updateActionButtons();

  // Scrollable list (mirrors the dialog's .dir-dialog-list).
  bodyEl = document.createElement('div');
  bodyEl.className = 'files-card-list';
  body.appendChild(bodyEl);

  root.appendChild(body);
  ctx.container.appendChild(root);

  // No filesystem-change subscription is needed: refresh is driven by the
  // background poll loop (startPolling), which covers LOCAL and REMOTE folders
  // alike and is started as soon as a directory is rendered.

  // Load the listing immediately.
  void loadRoot();

  // The OS clipboard can change while this view is open (the user copies a file
  // in Explorer/Finder), so re-probe it whenever the window regains focus and
  // once now, to enable Paste for files that are already copied.
  if (!clipboardFocusHandler) {
    clipboardFocusHandler = () => {
      void probeClipboardCount();
    };
    window.addEventListener('focus', clipboardFocusHandler);
  }
  void probeClipboardCount();

  // ---- Ctrl/Cmd + C / X / V clipboard shortcuts ----
  //
  // Ctrl+C (or Cmd+C on macOS) copies the SELECTED entry through the very same
  // path as the Copy button, so a LOCAL entry is published to the OPERATING
  // SYSTEM clipboard (pasting into Explorer/Finder works) and a REMOTE entry is
  // kept in memory. Ctrl+X arms a MOVE of the selected entry instead: nothing is
  // transported, the row is dimmed, and the next Ctrl+V relocates it through
  // axle:moveEntry exactly like a drag-and-drop (Escape cancels). Ctrl+V pastes
  // into the shown directory exactly like the
  // Paste button, preferring the OS clipboard for local targets. The card is
  // made focusable and takes focus on a click inside the listing, so the
  // shortcuts only act on the Files tab while it holds focus. Editing text in
  // the path box keeps the native copy/paste behaviour because a focused INPUT
  // is never hijacked.
  root.tabIndex = -1;
  root.style.outline = 'none';

  const focusCardOnMouseDown = (ev: MouseEvent): void => {
    const target = ev.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'BUTTON' ||
        target.isContentEditable)
    ) {
      return;
    }
    root.focus();
  };
  const onCardKeydown = (ev: KeyboardEvent): void => {
    const target = ev.target as HTMLElement | null;
    // Never hijack a shortcut while the user is editing text (path box, etc.):
    // the native editing keys and behaviour must keep working there.
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable)
    ) {
      return;
    }

    // F5 reloads the listing, exactly like the Refresh button on the path row.
    // preventDefault is essential here: without it Electron reloads the WHOLE
    // window, throwing the tab away instead of just re-listing the directory.
    if (ev.key === 'F5') {
      ev.preventDefault();
      void loadRoot();
      return;
    }

    // F12 renames the SELECTED entry, exactly like the Rename button. Main may
    // also bind F12 to DevTools, so swallow the default before handling it.
    if (ev.key === 'F2') {
      if (!selectedEntry) return;
      ev.preventDefault();
      void renameSelectedEntry();
      return;
    }

    // The Delete key removes the SELECTED entry, exactly like the Delete button
    // - deleteSelectedEntry still asks for confirmation, so a press never
    // removes anything silently. Only a bare Delete (no Ctrl/Alt/Meta) is taken,
    // leaving those combinations to the rest of the app.
    if (ev.key === 'Delete' && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
      if (!selectedEntry) return;
      ev.preventDefault();
      void deleteSelectedEntry();
      return;
    }

    // Escape cancels a PENDING CUT, the usual way out of a move the user has
    // armed but not committed. It sits before the modifier guard below because
    // Escape carries no Ctrl/Cmd. A cut armed elsewhere is left untouched when
    // nothing is pending, so Escape keeps its other meanings in the app.
    if (ev.key === 'Escape' && cutEntry) {
      ev.preventDefault();
      clearCutState();
      return;
    }

    // ---- Ctrl/Cmd + C / X / V clipboard shortcuts ----
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
    const key = ev.key.toLowerCase();
    if (key === 'c') {
      if (!selectedEntry) return;
      ev.preventDefault();
      void copySelectedEntry();
    } else if (key === 'x') {
      // Cut arms a MOVE: nothing is transported until Paste, which then relocates
      // the entry through axle:moveEntry instead of copying it.
      if (!selectedEntry) return;
      ev.preventDefault();
      void cutSelectedEntry();
    } else if (key === 'v') {
      ev.preventDefault();
      void pasteClipboard();
    }
  };
  root.addEventListener('mousedown', focusCardOnMouseDown, true);
  root.addEventListener('keydown', onCardKeydown);

  return {
    el: root,
    refresh: () => void loadRoot(),
    dispose: () => {
      // Detach the Ctrl+C/V listeners and the focus helper.
      root.removeEventListener('mousedown', focusCardOnMouseDown, true);
      root.removeEventListener('keydown', onCardKeydown);
      // Drop any open context menu and its dismiss listeners before teardown,
      // and forget the card element the menu was parented to.
      closeFileContextMenu();
      // Forget the '\u2026' (More actions) button the toolbar was anchored to.
      miscButtonEl = null;
      // Forget the command-line button as well. cmdLineOpen is deliberately
      // NOT reset: the command line belongs to the view space, which keeps
      // running after this tab closes, and a rebuilt view repaints from the
      // live state when it next asks.
      cmdLineBtn = null;
      // Drop the hover toolbar and its dismissers too, and forget the elements
      // its button list and anchoring referred to.
      closePathToolbar();
      toolbarButtons = [];
      pathRowEl = null;
      cardEl = null;

      // Stop the background refresh loop and drop every tracked directory and
      // cached signature so no timer or listing work is left running after the
      // tab closes (clearDirTracking calls stopPolling).
      clearDirTracking();

      bodyEl = null;
      // The shared path box owns document-level listeners (the outside-click
      // that leaves search mode), so it must be disposed rather than merely
      // dropped with the DOM.
      if (pathBox) {
        pathBox.dispose();
        pathBox = null;
      }
      pathInputEl = null;

      // Drop the OS-clipboard focus probe so a closed tab leaves no listener
      // behind (the window outlives this view).
      if (clipboardFocusHandler) {
        window.removeEventListener('focus', clipboardFocusHandler);
        clipboardFocusHandler = null;
      }
      systemClipboardCount = 0;
      // Drop the toolbar references: they point at DOM that is being removed, and
      // a rebuilt view creates its own buttons.
      actionButtons = null;
      loadToken++;
    },
  };
}

/** Reload the listing from disk (called when the working dir changes). */
export function refreshFiles(): void {
  if (bodyEl) void loadRoot();
}

/**
 * Point this view at a model's working directory (called by the renderer on
 * model switch) and reload it.
 */
export function setFilesModelName(modelName: string | null): void {
  currentModelName = modelName;
  if (bodyEl) void loadRoot();
}

/**
 * Register the handler invoked by the Files tab's '...' (Change Dir) button.
 * The renderer supplies the handler that opens the folder chooser and applies
 * the chosen directory to the active model (see renderer.ts).
 */
export function setFilesChangeDirHandler(fn: (() => void) | null): void {
  changeDirHandler = fn;
}

/**
 * Register the handler invoked when the user types a path in the editable box.
 * The renderer supplies the handler that verifies the path and, when valid,
 * applies it to the active model; it resolves true on success (the box keeps
 * the typed value) or false on failure (the box reverts).
 */
export function setFilesSetDirHandler(fn: ((path: string) => Promise<boolean>) | null): void {
  setDirHandler = fn;
}

/**
 * Register the handler invoked when the user DOUBLE-CLICKS a FILE row. The
 * renderer supplies the handler that copies the file's name into the active
 * model's chat box (see renderer.ts). Passing null disables the behaviour.
 */
export function setFilesInsertToChatHandler(fn: ((fileName: string) => void) | null): void {
  insertToChatHandler = fn;
}

/** The local root path currently shown (empty when remote/unresolved). */
export function getFilesRootPath(): string {
  return rootPath;
}

/** The remote server name currently shown (empty when local/unresolved). */
export function getFilesRemoteServerName(): string {
  return remoteServerName;
}
