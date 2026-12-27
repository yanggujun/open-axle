/**
 * fileEditor.ts - the modal code editor opened from the 'Files' tab.
 *
 * Hosts Monaco, the editor VS Code is built on, in an overlay dialog sized to
 * about half of the window. The dialog is source-agnostic: the caller passes
 * the display name, the initial text and a save callback, so the same dialog
 * can serve local files, remote files or any future source.
 *
 * Bundling: monaco-editor is imported through its package entry and pruned and
 * emitted by MonacoWebpackPlugin (see webpack.renderer.config.ts). The plugin
 * also produces the language workers, which the editor loads from blob: URLs.
 * The application sets no Content-Security-Policy (neither a meta tag in
 * src/index.html nor a header in src/main.ts), so those workers are allowed.
 *
 * Presentation lives in src/workingDir.css (.file-editor*).
 */

import * as monaco from 'monaco-editor';
// The dialog BOX - overlay, header, title, dirty dot, close button and the
// searchable path line - is shared with the vim pane (src/surfaceCommon.ts), so
// toggling VIM VIEW cannot shift the window by a pixel.
import { buildDialogChrome, createSaveController } from './surfaceCommon';
import type { PathBoxHandle } from './pathBox';
// Maximize / restore artwork. The path data lives in src/icons.ts with every
// other icon in the app, so this dialog and the vim pane (src/vimTextPane.ts)
// draw the SAME glyph - they used to each carry their own copy and drifted.
import { MAXIMIZE_PATHS, RESTORE_PATHS } from './icons';
// The 500 ms refresh thread (src/fileRefresh.ts). Every editor registers ITSELF,
// so a file changed on disk - by an agent task, a build or the user's own
// terminal - reaches this buffer without the host having to wire anything. The
// view-space tabs and the floating dialogs opened from them are covered by this
// same registration, because both go through openFileEditor.
import { registerRefreshTarget } from './fileRefresh';

/** What a save callback must resolve with. */
export interface FileEditorSaveResult {
  ok: boolean;
  error?: string;
}

/** Options accepted by openFileEditor. */
export interface FileEditorOptions {
  /** Display name shown in the dialog header (for example renderer.ts). */
  fileName: string;
  /** Full path of the file; shown under the title and passed to save. */
  filePath: string;
  /** Initial text placed in the editor. */
  content: string;
  /**
   * The text `content` was last PERSISTED as, when the incoming buffer already
   * carries edits that are not on disk yet.
   *
   * A dirty check compares `content` against this baseline. Omitted - the usual
   * case - the baseline IS `content`, so the dialog opens clean because the
   * caller handed over exactly what was saved.
   *
   * The view space passes it when it re-hosts a tab's LIVE buffer in a floating
   * dialog: the buffer there already includes the user's unsaved edits, and
   * without this baseline the dialog would consider itself up to date, disable
   * Save and give the user no way to persist those edits from the dialog.
   */
  savedContent?: string;
  /** Explicit Monaco language id; inferred from fileName when omitted. */
  language?: string;
  /**
   * Persist the edited text. Resolve with { ok: false, error } (or throw) to
   * report a failure; the dialog then stays open with the message shown.
   *
   * OPTIONAL: it is omitted for a VIEW-ONLY dialog, where nothing is persisted
   * and no Save button is rendered.
   */
  save?: (content: string) => Promise<FileEditorSaveResult>;
  /**
   * Open the dialog VIEW-ONLY. Monaco refuses edits, the Save button is not
   * mounted and Ctrl/Cmd+S is not bound, so the same editor can render a text
   * file for reading (the Files tab's 'View' item) without any way to modify
   * it. The close paths never prompt, because a read-only buffer is never
   * dirty.
   */
  readOnly?: boolean;
  /**
   * Mount WITHOUT the modal chrome: no dimmed backdrop, no backdrop
   * dismissal, no Escape-to-close, no resize grip, no maximize button, no
   * title bar and no footer action buttons (Close/Cancel and Save).
   * The dialog box itself (path line, editor surface and a transient
   * save-status line) is rendered into `parent` as an ordinary block
   * element, which is how the view space in src/viewSpace.ts embeds this
   * same Monaco editor inside a tab panel instead of a floating window.
   *
   * An embedded instance therefore has no header and no footer buttons: it
   * is closed through its view-space tab, which routes through `requestClose`
   * (so a dirty buffer still asks before discarding), and the host is told
   * through `onClose` so it can drop the owning tab. Saving stays available
   * on Ctrl/Cmd+S and reports 'Saving...' / 'Saved' / errors on the status
   * line, which is the only part of the footer that is kept.
   */
  embedded?: boolean;
  /**
   * Called exactly once, after the editor has disposed itself and been
   * detached from the DOM. Never called for a close that was cancelled on a
   * dirty buffer, because nothing was disposed in that case.
   *
   * Used by the view space to remove the tab that owned this instance.
   */
  onClose?: () => void;
  /**
   * Called whenever the buffer becomes dirty or clean, but only on a CHANGE
   * (a no-op refresh does not fire it).
   *
   * An embedded instance renders no title bar, so the dot that normally marks
   * unsaved changes has nowhere to live; this callback lets the host (the view
   * space) paint that signal on its own tab instead. A throwing callback is
   * contained, so it can never break the editor.
   *
   * Ignored by a view-only instance, which reports false exactly once.
   */
  onDirtyChange?: (dirty: boolean) => void;
  /**
   * Called after a save SUCCEEDED, with the text that was just persisted.
   *
   * More than one editor can show the same file - the view space keeps a tab
   * open while its floating dialog is the one doing the saving - and the two
   * hold INDEPENDENT Monaco buffers. Without this notification only the saving
   * editor would learn that the text reached disk: the other would keep
   * comparing its own buffer against the pre-save baseline, stay marked dirty
   * and prompt to discard edits that were already written.
   *
   * The receiving editor adopts the text through FileEditorHandle.markSaved.
   * A throwing callback is contained, so it can never turn a completed save
   * into an error.
   *
   * Ignored by a view-only instance, which has no save path at all.
   */
  onSaved?: (content: string) => void;
  /** Optional mount point; defaults to document.body. */
  parent?: HTMLElement;
}

/** Live handle returned by openFileEditor. */
export interface FileEditorHandle {
  /** The overlay element (already attached to the DOM). */
  el: HTMLElement;
  /** Dispose the editor and remove the dialog (asks before discarding edits). */
  close: () => void;
  /**
   * Put the keyboard inside the Monaco editor.
   *
   * The view space calls this to hand the caret BACK to the buffer after the
   * tab strip or the header took the focus (src/viewSpace.ts: the Escape
   * listener in ensureDom() and the refocus that follows closing the active
   * tab in removeTab()). The vim pane has always exposed the same method
   * (VimTextPaneHandle.focus), which is what made the two text surfaces
   * interchangeable there - without it the Monaco tab silently skipped the
   * refocus, so closing a file put the keyboard nowhere in plain view.
   *
   * Does nothing once the editor has been disposed, so a stale handle can
   * never throw on a disposed Monaco model.
   */
  focus: () => void;
  /** True while the buffer differs from the last saved text. */
  isDirty: () => boolean;
  /**
   * The LIVE text currently held by the editor, read straight from the
   * Monaco model instead of the `content` string this instance was opened
   * with.
   *
   * The two differ as soon as the user types: `content` is only the INITIAL
   * snapshot, while this getter describes the buffer as it is right now
   * (saved or not). A host that re-hosts the same buffer somewhere else - the
   * view space hands it to a floating dialog when the user presses 'open in a
   * modal dialog' - must therefore use this getter, or the new dialog would
   * show the file as it looked when the tab was opened and silently lose
   * every edit made since.
   *
   * Returns '' after the editor has been disposed, so a stale handle can never
   * throw on a disposed Monaco model.
   */
  getContent: () => string;
  /**
   * The text the LIVE buffer was last PERSISTED as - its dirty baseline.
   *
   * The counterpart of `getContent`: together they let a host pass this buffer
   * on WITHOUT losing its unsaved state. The view space reads both when the
   * user toggles a tab into a floating dialog, so the new dialog receives the
   * current text as `content` and this value as `savedContent` and therefore
   * opens dirty, with Save enabled, exactly like the tab it came from.
   *
   * Returns '' after the editor has been disposed.
   */
  getSavedContent: () => string;
  /**
   * Adopt a text another editor PERSISTED for the same file.
   *
   * The receiving end of FileEditorOptions.onSaved. More than one editor can
   * show one file at a time - a view-space tab plus the floating dialog it was
   * toggled into - and they hold INDEPENDENT Monaco buffers, so a save in the
   * dialog does not touch the tab on its own. Calling this with the saved text
   * makes this editor adopt it as its baseline (and as its buffer, when the two
   * differ), which clears the unsaved marker and the discard prompt on the
   * close path.
   *
   * Does nothing once the editor has been disposed.
   */
  markSaved: (content: string) => void;
  /**
   * Adopt bytes that were just read BACK FROM DISK for this same file.
   *
   * This is the receiving end of the 500 ms refresh thread (src/fileRefresh.ts),
   * which re-reads every open file so a view cannot go stale while an agent
   * task, a build or the user's own terminal rewrites it.
   *
   * It is deliberately NOT markSaved: that one exists for a save performed by
   * ANOTHER editor of the same file and is meant to be overridden by whatever
   * the user has typed since. A disk refresh is the opposite situation - the
   * file changed underneath a buffer nobody touched - so this call
   *   - does nothing while the buffer is DIRTY (the user's edits win, and the
   *     file on disk is not a newer version of what they are writing),
   *   - does nothing while a save is in flight,
   *   - does nothing when the bytes are identical (so an untouched file costs
   *     no repaint and no caret movement),
   *   - and, when it does fire, replaces the buffer, moves the baseline and
   *     restores the caret, the selection and the scroll offset, so the file
   *     simply becomes what is on disk without the view jumping.
   *
   * Does nothing once the editor has been disposed.
   */
  reloadFromDisk: (content: string) => void;
}

// ---------------------------------------------------------------------------
// Live-instance registry for the refresh thread
// ---------------------------------------------------------------------------

/**
 * Unsubscribe thunks of every editor currently registered with
 * src/fileRefresh.ts.
 *
 * The registration itself would be enough to RECEIVE updates; this set exists
 * to TEAR THEM DOWN. disposeAll() has to unsubscribe the exact thunk its own
 * registration returned, and keeping the set here means the unregistration can
 * happen even for a dialog nobody holds a handle to - which is the normal case
 * for the floating dialogs the view space opens (src/viewSpace.ts, openModal):
 * they are fire-and-forget, so nothing outside this module could ever cancel
 * their timers.
 *
 * Entries are added on open and removed on dispose, so the set stays in step
 * with the editors that are actually on screen.
 */
const editorRefreshThunks = new Set<() => void>();

// The extension -> Monaco language table used to live here. It now has a
// single home in ./languages, shared with the vim pane (src/vimHighlight.ts),
// which previously kept a second, drifting copy: one file could be coloured in
// the Monaco dialog and left plain in vim view. The re-export below keeps this
// module's public surface - and every existing importer - unchanged.

// Re-exported so this module's public surface is unchanged: callers still
// import monacoLanguageFor from './fileEditor' and still get 'plaintext' back
// for an unknown or deliberately uncoloured file.
// A re-export does NOT create a local binding, and this module also USES
// monacoLanguageFor - it is the fallback when the caller passes no language -
// when it creates the Monaco model. So the name is imported here and then
// re-exported, which keeps the public surface identical for every caller.
import { monacoLanguageFor } from './languages';
export { monacoLanguageFor };

/**
 * Open the modal code editor and return a handle that disposes it.
 *
 * The dialog is appended to the given parent (document.body by default) and
 * closes on Escape, the close button, Cancel, or a click on the dimmed
 * backdrop. While the buffer is dirty those paths confirm first so edits are
 * never lost silently, and Ctrl/Cmd+S saves without leaving the dialog.
 */
export function openFileEditor(options: FileEditorOptions): FileEditorHandle {
  const parent = options.parent || document.body;

  // ---- DOM skeleton ----
  // An EMBEDDED instance (mounted by the view space) is an ordinary block
  // inside its host panel: the wrapper carries no dimming/backdrop styling and
  // the box is not announced as a modal dialog, because it does not block the
  // rest of the UI. Every guard below keys off this single flag.
  const embedded = options.embedded === true;

  // The box is built by src/surfaceCommon.ts, the SAME builder the vim pane
  // uses, so the two surfaces cannot drift apart. The aliases below keep the
  // rest of this function reading exactly as it did - only the construction
  // moved out.
  const chrome = buildDialogChrome({
    fileName: options.fileName,
    filePath: options.filePath,
    embedded,
    // An embedded instance ignores Escape (the host window owns the keyboard),
    // so the tooltip must not advertise a shortcut that does nothing.
    closeTitle: embedded ? 'Close' : 'Close (Esc)'
  });

  const overlay = chrome.overlay;
  const dialog = chrome.dialog;
  const header = chrome.header;
  const title = chrome.title;
  const dirtyDot = chrome.dirtyDot;
  const closeBtn = chrome.closeButton;

  // Maximize / restore toggle, placed left of the close button. The two icons
  // are inline SVG so the states swap without an icon font, and currentColor
  // keeps them in step with the hover colour set in workingDir.css. This is the
  // same control src/imageViewer.ts puts in its header.
  const SVG_NS = 'http://www.w3.org/2000/svg';

  // The path data is imported (src/icons.ts) so the vim pane can draw the very
  // same mark instead of a lookalike: readonly because it is shared, never
  // mutated here.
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

  const maxBtn = document.createElement('button');
  maxBtn.className = 'file-editor-max';
  maxBtn.type = 'button';

  // The maximize/restore toggle only makes sense for the floating dialog: an
  // embedded instance is already pinned inside its view-space panel, so the
  // control is not mounted and onToggleMaximize is never wired below.
  // buildDialogChrome already appended the title, the dirty dot and the close
  // button in that order, so this single insertBefore keeps the row exactly as
  // it was: title -> dirtyDot -> maxBtn -> closeBtn.
  if (!embedded) header.insertBefore(maxBtn, closeBtn);

  // The path line arrives WITH the shared chrome (src/surfaceCommon.ts), so it
  // is the same searchable box the view-space tab bar, the image preview and
  // the vim pane mount. `pathLine` stays an alias for the box's root element,
  // which keeps every appendChild / geometry reference below unchanged (the
  // dialog's own flex column is untouched).
  const pathBox: PathBoxHandle = chrome.pathBox;
  const pathLine = pathBox.el;

  const surface = document.createElement('div');
  surface.className = 'file-editor-surface';

  const footer = document.createElement('div');
  footer.className = 'file-editor-footer';

  const status = document.createElement('span');
  status.className = 'file-editor-status';

  // A VIEW-ONLY dialog has nothing to persist, so its only button CLOSES and
  // the header says so. The Save element is still created (the dirty/save
  // bookkeeping below references it) but it is never appended to the footer.
  const viewOnly = options.readOnly === true;

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'file-editor-btn';
  cancelBtn.type = 'button';
  cancelBtn.textContent = viewOnly ? 'Close' : 'Cancel';

  const saveBtn = document.createElement('button');
  saveBtn.className = 'file-editor-btn primary';
  saveBtn.type = 'button';
  saveBtn.textContent = 'Save';
  saveBtn.title = 'Save (Ctrl+S)';

  footer.appendChild(status);
  // The footer ACTIONS belong to the floating dialog. An embedded instance
  // is closed by its view-space tab and saved with Ctrl/Cmd+S, so mounting
  // Close/Cancel and Save would only repeat controls the host already owns.
  // The buttons are still created above (the same create-but-do-not-append
  // pattern viewOnly uses for Save) so doSave and refreshDirty keep valid
  // references; they are simply never attached here. What remains is the
  // status span, and the row starts hidden so an empty status cannot paint a
  // stray strip - setStatus reveals it only while there is something to say.
  if (!embedded) {
    footer.appendChild(cancelBtn);
    if (!viewOnly) footer.appendChild(saveBtn);
  } else {
    footer.classList.add('hidden');
  }

  if (viewOnly) {
    title.title = options.filePath + ' (read-only)';
    title.textContent = options.fileName;
  }

  // Bottom-right grip that makes the dialog resizable with the mouse. It is an
  // absolutely positioned child of the dialog (see .file-editor-resize), so it
  // overlays the footer corner without taking part in the flex column. The
  // gesture itself is wired in onGripMouseDown and mirrors the image viewer's
  // grip plus makeResizable in src/rightWorkspace.ts.
  // The grip belongs to the floating dialog only: an embedded instance is
  // sized by the view-space resizer, so the corner grip is skipped entirely.
  const resizeGrip = document.createElement('div');
  resizeGrip.className = 'file-editor-resize';
  resizeGrip.title = 'Drag to resize';

  // The TITLE BAR is not part of an embedded instance. The view-space tab
  // already shows the file name and its own close marker, so a header would
  // spend a whole row repeating both. The path line and the editor surface
  // are kept, and the footer keeps ONLY its transient save-status line: the
  // Close/Cancel and Save buttons are dialog-only, because the tab closes the
  // file and Ctrl/Cmd+S saves it. The unsaved-changes signal (whose dot lives
  // in the skipped header) is reported to the host through
  // options.onDirtyChange instead.
  if (!embedded) dialog.appendChild(header);
  dialog.appendChild(pathLine);
  dialog.appendChild(surface);
  dialog.appendChild(footer);
  if (!embedded) dialog.appendChild(resizeGrip);
  overlay.appendChild(dialog);
  parent.appendChild(overlay);

  // ---- Editor ----
  const model = monaco.editor.createModel(
    options.content,
    options.language || monacoLanguageFor(options.fileName)
  );

  const editor = monaco.editor.create(surface, {
    model,
    theme: 'vs-dark',
    // A view-only dialog must REFUSE edits, not merely fail to save them.
    readOnly: viewOnly,
    automaticLayout: true,
    fontSize: 13,
    fontFamily: 'Consolas, Courier New, monospace',
    // ---- Line numbers + scrollbar: ONE SPEC, TWO SURFACES ----------------
    // The vim view (src/vimTextPane.ts + src/vimTextPane.css) draws its OWN
    // gutter and its OWN scrollbar instead of Monaco's, so the two surfaces
    // only look like the same editor if both sides agree on the same numbers.
    // The block below IS that agreement; src/vimTextPane.css repeats the same
    // values as CSS custom properties, and each rule points back here.
    //
    // 19px rows: Monaco derives this from fontSize * 1.5, and the vim pane
    // hard-codes LINE_HEIGHT = 19 for exactly the same reason.
    lineHeight: 19,
    lineNumbers: 'on',
    // Reserve the same THREE digits the vim gutter reserves by default
    // (--vim-gutter-ch: 3), so a short file's numbers do not sit further left
    // in one view than in the other, and a buffer that grows past 999 lines
    // widens both columns at the same moment.
    lineNumbersMinChars: 3,
    // The gap between the numbers and the text. The vim rows carry the same
    // 12px of left padding (.vim-pane-line), which is what PAD_X in
    // src/vimTextPane.ts positions the cursor with, and the gutter's own
    // box-shadow repeats the same 12px so the gap survives horizontal panning.
    // All three numbers move together: a value here that the vim side does not
    // share shifts the text sideways the moment VIM VIEW is toggled.
    lineDecorationsWidth: 12,
    // Neither column exists in the vim view, so leaving them on would push the
    // text - and the gutter with it - sideways every time VIM VIEW is toggled.
    glyphMargin: false,
    folding: false,
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    tabSize: 2,
    wordWrap: 'off',
    // Scrollbar geometry, PINNED so it cannot drift with the platform default
    // and so it matches the 14px bar src/vimTextPane.css draws. Both sides are
    // 'auto' (shown only while the buffer overflows) and both drop the drop
    // shadow. The vs-dark palette supplies the thumb colours that the vim
    // ::-webkit-scrollbar rule repeats, so the two thumbs are the same grey.
    scrollbar: {
      vertical: 'auto',
      horizontal: 'auto',
      verticalScrollbarSize: 14,
      horizontalScrollbarSize: 14,
      useShadows: false,
      alwaysConsumeMouseWheel: false
    },
    fixedOverflowWidgets: true
  });

  // ---- State ----
  // The baseline the dirty check compares against. Normally the text this
  // editor was opened with; a caller that hands over a buffer whose edits are
  // not on disk yet (the view space re-hosting a dirty tab) also passes that
  // file's last SAVED text, so the dialog opens dirty and Save stays clickable.
  // The baseline, the dirty flag and the in-flight save state now live in the
  // shared createSaveController (src/surfaceCommon.ts), which the vim pane uses
  // too. What stays here is the dialog's own LIFECYCLE: whether it is closed and
  // whether it is pinned to the work area.
  let closed = false;
  // True while the dialog is pinned to the work area. Only the header's
  // maximize button touches this; the stylesheet owns the geometry (see
  // .file-editor.maximized in workingDir.css).
  let maximized = false;

  /**
   * Teardown thunk of this instance's registration with the 500 ms refresh
   * thread (src/fileRefresh.ts), or null while the surface is not registered.
   *
   * Kept per instance so disposeAll() can cancel exactly this editor's
   * subscription. Without it a closed dialog would keep receiving disk reads
   * twice a second and try to write them into a disposed Monaco model.
   */
  let unsubscribeRefresh: (() => void) | null = null;

  // ---- Drag to resize ----
  // Minimums mirror .file-editor in workingDir.css so a drag can never shrink
  // the dialog below the size the stylesheet allows. DIALOG_MARGIN keeps that
  // much gap to the window edges, matching the image viewer.
  const MIN_DIALOG_W = 520;
  const MIN_DIALOG_H = 320;
  const DIALOG_MARGIN = 24;

  // Last size the user dragged to. Remembered so restoring from maximized puts
  // the dialog back where it was instead of at the stylesheet default.
  let userWidth = 0;
  let userHeight = 0;

  // Active drag gesture state (see onGripMouseDown).
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  // ---- Drag to move ----
  // Last top-left the user dragged the dialog to, in VIEWPORT px. Remembered so
  // a restore from maximized puts the dialog back where the user left it.
  // hasUserPos stays false until the first move, so an untouched dialog keeps
  // its flex-CENTRED position instead of snapping to 0/0.
  let userLeft = 0;
  let userTop = 0;
  let hasUserPos = false;

  // Active drag-to-move gesture state (see onHeaderMouseDown).
  let moveOffsetX = 0;
  let moveOffsetY = 0;
  // The dialog's size, measured ONCE when the gesture starts and reused for
  // its whole duration.
  //
  // It must NOT be re-read from dialog.offsetWidth/offsetHeight on every
  // mousemove: offsetWidth is an OUTER size (content + padding + border),
  // while an inline width/height sets the CONTENT box, so every
  // read-then-write cycle adds the frame again and the dialog visibly GROWS
  // while it is being dragged. A measurement taken before any inline size is
  // applied keeps a move a pure translation.
  let moveWidth = 0;
  let moveHeight = 0;
  // Set once the current gesture has pinned the box to an explicit fixed
  // position and size, so those inline styles are written exactly one time
  // instead of on every frame.
  let movePinned = false;
  // Set while a title-bar drag actually displaced the dialog, so the trailing
  // double-click does not ALSO toggle maximize (two quick drags would
  // otherwise maximise the window under the user).
  let headerDragMoved = false;

  // The dirty flag, the change notification and the close-while-dirty prompt
  // are owned by createSaveController (src/surfaceCommon.ts), shared with the
  // vim pane. The controller is built below, once setStatus exists.

  const setStatus = (text: string, isError: boolean): void => {
    status.textContent = text;
    status.className = isError ? 'file-editor-status error' : 'file-editor-status';
    // With the action buttons gone, an embedded footer that says nothing
    // would still paint its padding and top border as an empty strip, so the
    // row is hidden while the text is empty and shown again for 'Saving...',
    // 'Saved' and save errors. The floating dialog keeps its footer visible
    // at all times, because its buttons live there.
    if (embedded) footer.classList.toggle('hidden', text.length === 0);
  };

  // THE SAVE / DIRTY STATE MACHINE, shared with the vim pane. Everything that
  // made this dialog different from that pane - the 1.5 s 'Saved' clear and the
  // three-button disable - is passed IN here, so the logic itself has one home.
  const saves = createSaveController({
    fileName: options.fileName,
    save: options.save,
    onSaved: options.onSaved,
    onDirtyChange: options.onDirtyChange,
    isReadOnly: viewOnly,
    autoClearStatusMs: 1500,
    getText: () => model.getValue(),
    // Rewrite the buffer only when it actually differs, so adopting an
    // identical text costs no repaint and does not move the caret.
    //
    // The old guard also skipped a VIEW-ONLY dialog. That is no longer wanted:
    // the read-only dialog is a legitimate destination for the 500 ms refresh
    // thread (src/fileRefresh.ts), which must be able to show a file that
    // changed on disk while it is being read. Nothing else can rewrite a
    // read-only buffer - it has no save path, so the only other caller of
    // setText, markSaved, is unreachable for it.
    setText: (text: string) => {
      if (model.getValue() !== text) {
        model.setValue(text);
      }
    },
    setStatus: (text, isError) => setStatus(text, isError),
    // The dirty flag arrives as a PARAMETER, never read back through `saves`:
    // the controller calls this once from its own constructor, when `saves` is
    // still unassigned, so reaching into it would throw on the temporal dead
    // zone the moment the dialog opened.
    setBusy: (busyState, dirtyState) => {
      saveBtn.disabled = busyState || !dirtyState;
      cancelBtn.disabled = busyState;
      closeBtn.disabled = busyState;
      // The dot lives in the title bar, which an embedded instance does not
      // render; the host is told through onDirtyChange instead.
      if (!embedded) dirtyDot.classList.toggle('hidden', !dirtyState);
    }
  });

  // A caller that re-hosts a LIVE buffer also passes the text it was last saved
  // as, so the dialog opens dirty and Save stays clickable. The controller seeds
  // its baseline from the buffer (options.content), so the saved text has to be
  // applied on top - and the initial button/dot state re-derived from it.
  if (typeof options.savedContent === 'string') saves.setBaseline(options.savedContent);
  saves.refresh();

  const changeSub = model.onDidChangeContent(() => {
    if (closed) return;
    // refreshDirty() and the in-flight `saving` flag both live in the shared
    // controller now, so this handler only has to delegate and clear the
    // transient status a normal edit invalidates.
    saves.refresh();
    if (!saves.isSaving()) setStatus('', false);
  });

  // ---- Lifecycle ----
  const disposeAll = (): void => {
    if (closed) return;
    closed = true;
    window.removeEventListener('keydown', onKeyDown, true);
    overlay.removeEventListener('mousedown', onOverlayMouseDown);
    maxBtn.removeEventListener('click', onToggleMaximize);
    header.removeEventListener('dblclick', onHeaderDoubleClick);
    // Drag listeners live on window while a gesture is active, so they are
    // detached here too: closing mid-drag must not leave a handler pointing at
    // a removed dialog. Removing absent listeners is a no-op.
    resizeGrip.removeEventListener('mousedown', onGripMouseDown);
    header.removeEventListener('mousedown', onHeaderMouseDown);
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onDragEnd);
    window.removeEventListener('mousemove', onMoveMove);
    window.removeEventListener('mouseup', onMoveEnd);
    // An interrupted drag may still have text selection suppressed.
    document.body.style.userSelect = '';
    changeSub.dispose();
    // The path box owns a document-level mousedown listener (to leave search
    // mode on an outside click) and a debounce timer, so it is disposed with
    // the dialog rather than left attached to a removed element.
    pathBox.dispose();
    // Leave the 500 ms refresh thread (src/fileRefresh.ts) BEFORE the model is
    // disposed: a tick that is already in flight must not be handed a buffer
    // whose Monaco model is gone, and the registration would otherwise outlive
    // the dialog that asked for it.
    if (unsubscribeRefresh) {
      unsubscribeRefresh();
      editorRefreshThunks.delete(unsubscribeRefresh);
      unsubscribeRefresh = null;
    }
    editor.dispose();
    model.dispose();
    overlay.remove();
    // Tell the host only AFTER the DOM is gone, so a view-space tab is never
    // dropped while its editor is still half-disposed. A throwing callback must
    // not turn a completed close into an error, so it is contained here.
    if (options.onClose) {
      try {
        options.onClose();
      } catch (error) {
        console.error('[fileEditor] onClose handler failed', error);
      }
    }
  };

  const requestClose = (): void => {
    // The in-flight guard and the discard prompt both live in the shared
    // controller now: confirmDiscard() answers true for a clean or read-only
    // buffer, so a view-only dialog never asks about edits it cannot have.
    if (!saves.confirmDiscard()) return;
    disposeAll();
  };

  // ---- Drag to resize ----
  // Mirrors makeResizable in src/rightWorkspace.ts: the gesture runs on
  // window-level mousemove/mouseup so it survives the pointer leaving the
  // 16px grip, only the primary button starts it, and text selection is
  // suppressed for the duration. A maximized dialog is pinned by the
  // stylesheet, so the grip is inert (and hidden) in that mode.
  function onGripMouseDown(e: MouseEvent): void {
    if (closed || maximized || e.button !== 0) return;
    // Distance from the pointer to the dialog's bottom-right edge, so the
    // corner keeps following the pointer instead of snapping to it.
    dragOffsetX = e.clientX - dialog.offsetWidth;
    dragOffsetY = e.clientY - dialog.offsetHeight;
    document.body.style.userSelect = 'none';
    dialog.classList.add('resizing');
    window.addEventListener('mousemove', onDragMove);
    window.addEventListener('mouseup', onDragEnd);
    e.preventDefault();
  }

  function onDragMove(e: MouseEvent): void {
    if (closed) return;
    const maxW = Math.max(MIN_DIALOG_W, window.innerWidth - DIALOG_MARGIN * 2);
    const maxH = Math.max(MIN_DIALOG_H, window.innerHeight - DIALOG_MARGIN * 2);
    const width = Math.min(Math.max(e.clientX - dragOffsetX, MIN_DIALOG_W), maxW);
    const height = Math.min(Math.max(e.clientY - dragOffsetY, MIN_DIALOG_H), maxH);
    userWidth = Math.round(width);
    userHeight = Math.round(height);
    dialog.style.width = userWidth + 'px';
    dialog.style.height = userHeight + 'px';
    // Monaco is created with automaticLayout, so it re-measures by itself as
    // the box changes; calling layout() on every mousemove would only add work.
  }

  function onDragEnd(): void {
    if (closed) return;
    document.body.style.userSelect = '';
    dialog.classList.remove('resizing');
    window.removeEventListener('mousemove', onDragMove);
    window.removeEventListener('mouseup', onDragEnd);
    // One explicit re-measure at the end keeps the final size exact even if
    // automaticLayout's observer has not fired yet.
    editor.layout();
  }

  // ---- Drag to move ----
  // Pressing the title bar and dragging MOVES the dialog inside the app's main
  // work area, like a native window title bar. Only the floating, non-maximized
  // dialog moves: a maximized box is pinned by the stylesheet, and an embedded
  // instance has no header at all.

  // The top edge of the work area: the app's header band (model tab bar + dock
  // header), published as --app-header-height by src/renderer.ts. Keeps a
  // dragged dialog from sliding up under the native window controls.
  function headerBandTop(): number {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--app-header-height');
    const px = parseFloat(raw);
    return Number.isFinite(px) ? px : 0;
  }

  function onHeaderMouseDown(e: MouseEvent): void {
    if (closed || maximized || e.button !== 0) return;
    // Let the header's own controls (maximize, close) and any interactive child
    // keep their normal click/drag behaviour instead of starting a window move.
    if (e.target instanceof Element && e.target.closest('button, input, a, .path-box')) return;

    // Capture the dialog's CURRENT box before switching to fixed positioning,
    // so the first move does not jump: the default dialog is flex-CENTRED, and
    // pinning it needs an explicit left/top derived from that same rect.
    const rect = dialog.getBoundingClientRect();
    moveOffsetX = e.clientX - rect.left;
    moveOffsetY = e.clientY - rect.top;
    userLeft = rect.left;
    userTop = rect.top;
    // Remember the size HERE, before any inline style is written, and use
    // this same pair for the whole gesture. The box is not border-box, so
    // feeding a re-measured offsetWidth back into style.width on every
    // mousemove adds the padding and the border again and the dialog grows
    // while it is dragged; a size captured once cannot ratchet.
    //
    // rect gives the exact fractional box, which keeps the pinning step from
    // rounding a hairline off the width.
    moveWidth = rect.width;
    moveHeight = rect.height;
    movePinned = false;
    headerDragMoved = false;

    dialog.classList.add('moving');
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMoveMove);
    window.addEventListener('mouseup', onMoveEnd);
    e.preventDefault();
  }

  function onMoveMove(e: MouseEvent): void {
    if (closed) return;
    // The size measured at mousedown, NOT dialog.offsetWidth/offsetHeight:
    // those describe the OUTER box (content + padding + border) and writing
    // them back into style.width on every frame would add the frame again, so
    // the dialog grew a pixel or two per mousemove while it was dragged.
    const w = moveWidth;
    const h = moveHeight;
    const bandTop = headerBandTop();

    // Desired top-left from the pointer, then clamped so the dialog stays
    // inside the app's main work area: below the header band and within the
    // window on the right/bottom. The width is kept fully on screen so the
    // close / maximize buttons never leave the viewport.
    const maxLeft = Math.max(0, window.innerWidth - w);
    const maxTop = Math.max(bandTop, window.innerHeight - h);
    let left = e.clientX - moveOffsetX;
    let top = e.clientY - moveOffsetY;
    left = Math.min(Math.max(left, 0), maxLeft);
    top = Math.min(Math.max(top, bandTop), maxTop);

    userLeft = Math.round(left);
    userTop = Math.round(top);
    hasUserPos = true;
    headerDragMoved = true;

    // Switch from the flex-CENTRED default to an explicit fixed position. The
    // captured size is pinned too, so converting the box into fixed
    // positioning does not resize it.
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
    if (closed) return;
    dialog.classList.remove('moving');
    document.body.style.userSelect = '';
    window.removeEventListener('mousemove', onMoveMove);
    window.removeEventListener('mouseup', onMoveEnd);
    // One explicit re-measure after the move settles.
    editor.layout();
  }

  // Pin the dialog to the work area and back. The stylesheet owns both
  // geometries (.file-editor vs .file-editor.maximized); this handler only
  // flips the class and keeps the button describing what a click does next.
  function onToggleMaximize(): void {
    maximized = !maximized;
    dialog.classList.toggle('maximized', maximized);

    // A dragged inline size OR position would beat the stylesheet's
    // .maximized geometry, so both are dropped while pinned and re-applied on
    // restore, putting the dialog back exactly where the user left it.
    if (maximized) {
      dialog.style.position = '';
      dialog.style.margin = '';
      dialog.style.width = '';
      dialog.style.height = '';
      dialog.style.left = '';
      dialog.style.top = '';
    } else {
      if (userWidth > 0 && userHeight > 0) {
        dialog.style.width = userWidth + 'px';
        dialog.style.height = userHeight + 'px';
      }
      if (hasUserPos) {
        dialog.style.position = 'fixed';
        dialog.style.margin = '0';
        dialog.style.left = userLeft + 'px';
        dialog.style.top = userTop + 'px';
      }
    }

    maxBtn.textContent = '';
    maxBtn.appendChild(buildIcon(maximized ? RESTORE_PATHS : MAXIMIZE_PATHS));
    const label = maximized ? 'Restore size' : 'Maximize to screen';
    maxBtn.title = label;
    maxBtn.setAttribute('aria-label', label);
    maxBtn.setAttribute('aria-pressed', maximized ? 'true' : 'false');

    // automaticLayout already tracks the box, but asking for a layout makes the
    // re-measure deterministic instead of waiting for Monaco's next frame.
    editor.layout();
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    requestClose();
  }

  function onOverlayMouseDown(e: MouseEvent): void {
    if (e.target === overlay) requestClose();
  }

  // Double-click anywhere on the title bar toggles maximize / restore, the way
  // a native window title bar behaves. A double-click that lands on one of the
  // header's buttons (maximize, close) is IGNORED so those buttons keep their
  // own click semantics - the browser fires their single click first, and a
  // second toggle here would fight it. Embedded instances never reach this
  // handler: they have no header and no maximize control (see the `!embedded`
  // guards below).
  function onHeaderDoubleClick(e: MouseEvent): void {
    if (closed) return;
    if (e.target instanceof Element && e.target.closest('button')) return;
    // A double-click that followed an actual drag must not also toggle: moving
    // the window and maximizing it in one gesture would be surprising. Reset
    // the flag so the NEXT clean double-click toggles normally.
    if (headerDragMoved) {
      headerDragMoved = false;
      return;
    }
    onToggleMaximize();
  }

  // ---- Save ----
  // Both functions that used to live here - doSave and markSaved - are now
  // provided by `saves` (createSaveController, src/surfaceCommon.ts): the same
  // implementation the vim pane runs. What remains specific to this dialog is
  // how the text is read (a Monaco model), where the status goes, and which
  // buttons get disabled - all passed into the controller above.

  // ---- Wiring ----
  closeBtn.addEventListener('click', requestClose);
  // The footer actions exist only in the floating dialog, so an embedded
  // instance does not wire them: it saves through the Ctrl/Cmd+S command
  // below and is closed by its view-space tab through handle.close().
  if (!embedded) {
    cancelBtn.addEventListener('click', requestClose);
    saveBtn.addEventListener('click', () => { void saves.performSave(); });
  }

  // Dialog-only wiring. An embedded instance has no backdrop to click, no grip
  // to drag and must not steal Escape from the surrounding window, so those
  // listeners are attached for the floating dialog alone.
  if (!embedded) {
    maxBtn.appendChild(buildIcon(MAXIMIZE_PATHS));
    maxBtn.title = 'Maximize to screen';
    maxBtn.setAttribute('aria-label', 'Maximize to screen');
    maxBtn.setAttribute('aria-pressed', 'false');
    maxBtn.addEventListener('click', onToggleMaximize);
    header.addEventListener('dblclick', onHeaderDoubleClick);
    header.addEventListener('mousedown', onHeaderMouseDown);
    overlay.addEventListener('mousedown', onOverlayMouseDown);
    resizeGrip.addEventListener('mousedown', onGripMouseDown);
    window.addEventListener('keydown', onKeyDown, true);
  }

  // Ctrl/Cmd+S saves from inside the editor without leaving the dialog. A
  // view-only dialog has no save path at all, so the shortcut is not bound.
  if (!viewOnly) {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => { void saves.performSave(); });
  }

  // Seed the dirty state (and the buttons) before the first paint.
  saves.refresh();
  editor.setPosition({ lineNumber: 1, column: 1 });
  editor.focus();

  const handle: FileEditorHandle = {
    el: overlay,
    close: requestClose,
    // THE KEYBOARD COMES BACK HERE. The view space (src/viewSpace.ts) hands the
    // focus to the active tab's viewer after the tab strip or the header took
    // it - the Escape listener in ensureDom() and the refocus that follows
    // closing the active tab in removeTab(). The vim pane has always exposed
    // this member (VimTextPaneHandle.focus), so the two text surfaces stay
    // interchangeable and a plain-view tab is no longer skipped.
    //
    // The `closed` guard mirrors the other members: a stale handle must never
    // touch a disposed Monaco editor.
    focus: () => {
      if (!closed) {
        editor.focus();
      }
    },
    // The dirty flag and the baseline now live in the shared controller, which
    // keeps this handle a thin passthrough rather than a second source of truth.
    isDirty: () => saves.isDirty(),
    // The LIVE buffer, not options.content: a host that re-hosts this text
    // (the view space opening it in a floating dialog) must see every edit
    // made since the editor was opened. Reading a disposed model would throw,
    // so a closed handle reports '' instead.
    getContent: () => (closed ? '' : model.getValue()),
    // The baseline that buffer is measured against, so a host re-hosting this
    // text can keep its unsaved state: handing both values to the next editor
    // makes it open dirty instead of pretending the edits were saved.
    getSavedContent: () => (closed ? '' : saves.getBaseline()),
    // The receiving end of FileEditorOptions.onSaved: the host forwards a save
    // performed by ANOTHER editor of the same file here, so this buffer adopts
    // it and stops reporting unsaved changes for text that already reached disk.
    // The `closed` guard stays on this side: a stale handle must never touch a
    // disposed Monaco model.
    markSaved: (content: string) => { if (!closed) saves.markSaved(content); },
    // The receiving end of the 500 ms refresh thread (src/fileRefresh.ts).
    //
    // The four guards ARE the contract:
    //   - a disposed editor has no model left to write into;
    //   - a save in flight already owns the buffer for this tick;
    //   - a DIRTY buffer is the user's work, and the bytes on disk are not a
    //     newer version of it - overwriting here would silently destroy edits;
    //   - identical bytes mean there is nothing to do, so an untouched file
    //     costs no repaint and never moves the caret.
    //
    // When it does fire the view must not jump, so the caret, the selection and
    // the scroll offset are captured through Monaco's own view state and put
    // back afterwards; restoreViewState also clamps them when the new text is
    // shorter than the old one.
    //
    // The buffer and the baseline are moved TOGETHER through the shared
    // controller's markSaved, rather than setValue followed by setBaseline.
    // Doing it in two steps would make the dirty check run in between, with the
    // new text measured against the OLD baseline: the tab would light up its
    // unsaved marker and drop it again on every external change. markSaved
    // installs the text as both buffer and baseline in one step, so a refreshed
    // file stays clean from the first to the last frame.
    reloadFromDisk: (content: string) => {
      if (closed) {
        return;
      }
      if (saves.isSaving()) {
        return;
      }
      if (saves.isDirty()) {
        return;
      }
      if (model.getValue() === content) {
        return;
      }
      // Capture where the user is BEFORE the buffer is replaced: setValue()
      // collapses the selection and resets the scroll offset, and the whole
      // point of this refresh is that a file changing elsewhere on disk stays
      // unobtrusive.
      const selection = editor.getSelection();
      const position = editor.getPosition();
      const scrollTop = editor.getScrollTop();
      const scrollLeft = editor.getScrollLeft();

      // markSaved installs the text as buffer AND baseline in one step, so the
      // dirty check never runs with the new text measured against the old
      // baseline (which would flash the unsaved marker for a frame).
      saves.markSaved(content);

      // The caret and the scroll offset are restored BY HAND rather than
      // through editor.restoreViewState().
      //
      // restoreViewState is the richer call - it walks every editor
      // CONTRIBUTION on the way in - but it is NOT safe here: the word
      // highlighter cancels its own debouncer while restoring, which leaves
      // Monaco holding a rejected `Canceled` promise. Electron reports that as
      // an unhandled rejection ('Canceled: Canceled', from
      // WordHighlighter.restore -> Delayer.cancel) on every tick a file keeps
      // changing, and a try/catch does not help because the error is a promise
      // rejection, not a throw. The buffer is already correct at this point, so
      // the explicit pair below is both enough and quiet.
      if (selection && !selection.isEmpty()) {
        editor.setSelection(selection);
      } else if (position) {
        editor.setPosition(position);
      }
      editor.setScrollTop(scrollTop);
      editor.setScrollLeft(scrollLeft);
    }
  };

  // Join the 500 ms refresh thread. Registering HERE rather than in a host is
  // what covers the floating dialogs the view space opens: openModal hands back
  // no handle, so without this a dialog left open on a file an agent task is
  // rewriting would keep drawing the copy it was opened with.
  const unsubscribeRefreshThunk = registerRefreshTarget({
    filePath: options.filePath,
    kind: 'text',
    // Evaluated before every read, so a file the user is editing is not even
    // re-read while its buffer is dirty or its save is in flight.
    skip: () => closed || saves.isSaving() || saves.isDirty(),
    apply: (payload: { content?: string }) => {
      if (typeof payload.content === 'string') {
        handle.reloadFromDisk(payload.content);
      }
    }
  });
  unsubscribeRefresh = unsubscribeRefreshThunk;
  editorRefreshThunks.add(unsubscribeRefreshThunk);

  return handle;
}
