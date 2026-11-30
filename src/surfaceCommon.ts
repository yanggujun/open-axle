/**
 * surfaceCommon.ts - the chrome shared by the two text surfaces.
 *
 * src/fileEditor.ts (Monaco) and src/vimTextPane.ts (the VimView engine) are
 * deliberately DIFFERENT editors - one models the buffer as a Monaco model, the
 * other hands keystrokes to a headless engine - but the box they live in is the
 * same box. Both build it in exactly the same order with exactly the same
 * class names, because src/viewSpace.ts picks between them per tab and a user
 * toggling VIM VIEW must not see the window re-arrange itself.
 *
 * That identity was previously maintained by copy-and-paste: two header
 * skeletons, two dirty dots, two close buttons, two path boxes. Duplicating the
 * INTERFACE is correct (both return a handle the view space understands), but
 * duplicating the BOX is not - it is the part most likely to drift, and a drift
 * shows up as a one-pixel jump rather than an error.
 *
 * This module owns the box only. It knows nothing about editing, saving or
 * Monaco; the surfaces keep every knob that makes them different.
 */
import { buildPathBox } from './pathBox';
import type { PathBoxHandle } from './pathBox';

/** How to build one dialog's chrome. */
export interface DialogChromeOptions {
  /** Display name shown in the header. */
  fileName: string;
  /** Full path; becomes the title's tooltip and the path box's value. */
  filePath: string;
  /**
   * Mount as an ordinary block inside a host panel instead of a floating modal.
   *
   * This is the flag that decides the ROOT classes, whether the dialog is
   * announced as a modal at all, and what the close button advertises - so it
   * has to be passed identically by both surfaces or the two would disagree
   * about what kind of thing they are.
   */
  embedded: boolean;
  /** Extra classes appended to the root element ('.vim-pane-embed', ...). */
  overlayClass?: string;
  /** Extra classes appended to the dialog element ('.vim-pane', ...). */
  dialogClass?: string;
  /** Tooltip for the close button; defaults to 'Close' / 'Close (Esc)'. */
  closeTitle?: string;
}

/** The pieces of the shared box, ready to be assembled by the caller. */
export interface DialogChrome {
  /** Outermost element: the backdrop for a modal, a plain block when embedded. */
  overlay: HTMLDivElement;
  /** The box itself, carrying the header, path line and surface. */
  dialog: HTMLDivElement;
  /**
   * The header row, ALREADY holding the title, the dirty dot and the close
   * button.
   *
   * It is returned rather than appended because each surface slots one extra
   * control in before the close button - the editor's maximize toggle, the vim
   * pane's flexible spacer - and both must land in the same place to keep the
   * row looking the same. `header.insertBefore(node, chrome.closeButton)` gets
   * that right without this module having to know what the node is.
   */
  header: HTMLDivElement;
  /** File name; already carrying the full path as its tooltip. */
  title: HTMLSpanElement;
  /** The unsaved-changes marker, hidden until the host says otherwise. */
  dirtyDot: HTMLSpanElement;
  /** The × button; the caller wires its own click handler. */
  closeButton: HTMLButtonElement;
  /** The shared searchable path line, mounted by the caller. */
  pathBox: PathBoxHandle;
}

/** Attach extra class names to a base className without leaving stray spaces. */
function joinClasses(base: string, extra: string | undefined): string {
  const add = (extra ?? '').trim();
  return add.length > 0 ? base + ' ' + add : base;
}

/**
 * Build the dialog chrome both text surfaces share.
 *
 * The caller owns everything after this: whether the header is mounted at all
 * (an embedded surface has no title bar, because its host tab already shows the
 * file name), where the path line, the surface and the footer go, and when to
 * dispose the path box.
 */
export function buildDialogChrome(options: DialogChromeOptions): DialogChrome {
  const embedded = options.embedded;

  const overlay = document.createElement('div');
  overlay.className = joinClasses(
    embedded ? 'file-editor-embed' : 'file-editor-overlay',
    options.overlayClass
  );

  const dialog = document.createElement('div');
  dialog.className = joinClasses(
    embedded ? 'file-editor file-editor-inline' : 'file-editor',
    options.dialogClass
  );
  // An embedded surface sits inside a tab and does not block the rest of the
  // UI, so it must not be announced as a modal dialog.
  if (!embedded) {
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
  }

  const header = document.createElement('div');
  header.className = 'file-editor-header';

  const title = document.createElement('span');
  title.className = 'file-editor-title';
  title.textContent = options.fileName;
  title.title = options.filePath;

  const dirtyDot = document.createElement('span');
  dirtyDot.className = 'file-editor-dirty hidden';
  dirtyDot.textContent = '\u25cf';
  dirtyDot.title = 'Unsaved changes';

  const closeButton = document.createElement('button');
  closeButton.className = 'file-editor-close';
  closeButton.type = 'button';
  closeButton.textContent = '\u00d7';
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.title = options.closeTitle ?? (embedded ? 'Close' : 'Close (Esc)');

  header.appendChild(title);
  header.appendChild(dirtyDot);
  // Any surface-specific control is inserted BEFORE closeButton by the caller.
  header.appendChild(closeButton);

  // The same searchable path line the view-space tab bar mounts, so the path
  // looks and behaves identically on every surface - including its in-box
  // magnifier that turns the line into a file-search field.
  const pathBox = buildPathBox({
    path: options.filePath,
    className: 'path-box-inline'
  });

  return { overlay, dialog, header, title, dirtyDot, closeButton, pathBox };
}

// ==========================================================================
// Save / dirty controller
// ==========================================================================

/** What a save callback must resolve with. */
export interface SaveResult {
  ok: boolean;
  error?: string;
}

/** How one surface plugs its own editing model into the controller. */
export interface SaveControllerOptions {
  /** Display name, used only in the discard prompt. */
  fileName: string;
  /** Persist the text. Omitted for a read-only surface (no save path at all). */
  save?: (content: string) => Promise<SaveResult>;
  /** Called after a save SUCCEEDED, with the normalised text. */
  onSaved?: (content: string) => void;
  /** Called when the dirty flag CHANGES (never on a no-op refresh). */
  onDirtyChange?: (dirty: boolean) => void;
  /** A read-only surface is never dirty and never prompts to discard. */
  isReadOnly?: boolean;
  /**
   * How long 'Saved' stays on the status line before being cleared, in
   * milliseconds. 0 disables the timer entirely, for a surface that owns its
   * own transient messages.
   */
  autoClearStatusMs?: number;
  /**
   * The text as the surface compares it - the NORMALISED (LF) form.
   *
   * Kept apart from getPayloadText because the two genuinely differ for the vim
   * pane: its buffer is LF internally (the engine splits on '\n') while the
   * file's own separator has to be restored on the way out. Comparing the
   * payload against the baseline would leave a CRLF file permanently dirty.
   */
  getText: () => string;
  /** What actually reaches save(); defaults to getText(). */
  getPayloadText?: () => string;
  /** Adopt a text another surface persisted (see markSaved). */
  setText: (text: string) => void;
  /** Show a message; isError drives whatever styling the surface has. */
  setStatus: (text: string, isError: boolean) => void;
  /**
   * Enable/disable the surface's own buttons and repaint its dirty marker.
   *
   * The dirty flag arrives as the SECOND argument rather than being read back
   * from the controller: the controller calls setBusy once while it is still
   * being CONSTRUCTED (the trailing refresh), so a caller that reached into
   * the not-yet-assigned variable would hit the temporal dead zone and throw
   * on startup.
   */
  setBusy?: (busy: boolean, dirty: boolean) => void;
}

/** The controller handed back to a surface. */
export interface SaveController {
  /** Recompute the dirty flag, repaint, and report a CHANGE. */
  refresh: () => void;
  /** Persist the buffer through the caller's callback. */
  performSave: () => Promise<void>;
  /** Adopt a text another surface persisted for the same file. */
  markSaved: (content: string) => void;
  /** True while the buffer differs from the last saved text. */
  isDirty: () => boolean;
  /** True while a save is in flight. */
  isSaving: () => boolean;
  /** Ask before discarding: true when clean, read-only, or the user agreed. */
  confirmDiscard: () => boolean;
  /** Move the baseline (a surface that re-hosts a live buffer sets it up). */
  setBaseline: (text: string) => void;
  /** The baseline this buffer is measured against. */
  getBaseline: () => string;
}

/**
 * Build the save/dirty state machine both text surfaces share.
 *
 * This used to exist twice, once in src/fileEditor.ts and once in
 * src/vimTextPane.ts, with the same baseline / 'Saving…' / 'Saved' / error /
 * confirm-discard logic and two subtly different sets of side effects (the
 * editor cleared its status after 1.5 s and disabled three buttons; the pane
 * cleared nothing and disabled one). Folding it together means the surfaces can
 * differ only where they genuinely must - which is how the text is read, where
 * the status goes, and which buttons get disabled - and an improvement to the
 * save path no longer has to be made twice.
 *
 * The controller knows nothing about DOM beyond the callbacks it is given, and
 * nothing at all about Monaco or the Vim engine.
 */
export function createSaveController(options: SaveControllerOptions): SaveController {
  const readOnly = options.isReadOnly === true;
  const autoClear = options.autoClearStatusMs ?? 0;

  let baseline = options.getText();
  let dirty = false;
  let saving = false;
  /** Last dirty value reported, so onDirtyChange fires on a CHANGE only. */
  let reported = false;
  let statusTimer: number | null = null;

  // Both values travel together: the caller needs the dirty flag to decide
  // whether Save should be clickable, and reading it back from the controller
  // would hit the temporal dead zone during the constructor's own refresh().
  const busy = (value: boolean, dirtyState: boolean): void => {
    try {
      options.setBusy?.(value, dirtyState);
    } catch (e) {
      console.error('[surfaceCommon] setBusy failed', e);
    }
  };

  const status = (text: string, isError: boolean): void => {
    try {
      options.setStatus(text, isError);
    } catch (e) {
      console.error('[surfaceCommon] setStatus failed', e);
    }
  };

  const notify = (): void => {
    if (dirty === reported) return;
    reported = dirty;
    try {
      options.onDirtyChange?.(dirty);
    } catch (e) {
      // A host that throws must not break the bookkeeping.
      console.error('[surfaceCommon] onDirtyChange handler failed', e);
    }
  };

  const refresh = (): void => {
    // A read-only surface cannot be modified, so it is never dirty: keeping the
    // flag false also means the close path never asks to discard anything.
    dirty = readOnly ? false : options.getText() !== baseline;
    busy(false, dirty);
    notify();
  };

  const clearStatusLater = (): void => {
    if (autoClear <= 0) return;
    if (statusTimer !== null) {
      window.clearTimeout(statusTimer);
      statusTimer = null;
    }
    statusTimer = window.setTimeout(() => {
      statusTimer = null;
      status('', false);
    }, autoClear);
  };

  const performSave = async (): Promise<void> => {
    const save = options.save;
    // A read-only surface is created without a save callback, so there is
    // nothing to persist and this is a no-op for it.
    if (!save || readOnly || saving) return;
    const text = options.getText();
    if (text === baseline) {
      status('No changes to save', false);
      return;
    }
    const payload = options.getPayloadText ? options.getPayloadText() : text;
    saving = true;
    // The PRE-save dirty value: the buffer still differs from the baseline
    // while the write is in flight, which is what the buttons should show.
    // The finally block's refresh() recomputes both once it resolves.
    busy(true, dirty);
    status('Saving\u2026', false);
    try {
      const result = await save(payload);
      if (result && result.ok) {
        baseline = text;
        // The text reached disk, so every OTHER surface showing this file must
        // adopt it. Fired before the status line and contained, so a throwing
        // host cannot turn a completed save into an error.
        try {
          options.onSaved?.(text);
        } catch (e) {
          console.error('[surfaceCommon] onSaved handler failed', e);
        }
        status('Saved', false);
        clearStatusLater();
      } else {
        status((result && result.error) || 'Save failed', true);
      }
    } catch (e) {
      status(e instanceof Error ? e.message : String(e), true);
    } finally {
      saving = false;
      refresh();
    }
  };

  const markSaved = (content: string): void => {
    baseline = content;
    // Adopt it unconditionally: a caller that re-hosts a live buffer relies on
    // this to move both the baseline AND the text in one step.
    try {
      options.setText(content);
    } catch (e) {
      console.error('[surfaceCommon] setText failed', e);
    }
    refresh();
  };

  const confirmDiscard = (): boolean => {
    if (readOnly || !dirty) return true;
    return window.confirm('Discard unsaved changes to ' + options.fileName + '?');
  };

  refresh();

  return {
    refresh,
    performSave,
    markSaved,
    isDirty: () => dirty,
    isSaving: () => saving,
    confirmDiscard,
    // INSTALL AND RECOMPUTE, never just assign.
    //
    // A surface that re-hosts a LIVE buffer - the view space carrying a dirty
    // tab into the vim pane, or back into the editor - calls this AFTER the
    // constructor has already run its one refresh(), when `baseline` still
    // equalled the buffer. Assigning alone therefore left `dirty` (and with it
    // the Save enablement, the host's unsaved marker and onDirtyChange)
    // describing the buffer as it was BEFORE the baseline moved: the surface
    // reported itself clean while its text differed from the file, so
    // performSave() had nothing to compare against and Ctrl+S did nothing.
    //
    // Refreshing here fixes every caller at once and means a surface cannot
    // forget the second call - src/vimTextPane.ts never made it.
    setBaseline: (text: string) => {
      baseline = text;
      refresh();
    },
    getBaseline: () => baseline
  };
}
