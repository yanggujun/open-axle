/**
 * cmdPane.ts - the RENDERER half of the embedded command line.
 *
 * A plain xterm.js Terminal (plus the fit addon) wired to the IPC session that
 * src/cmdSession.ts owns in main. It renders the output stream and supplies the
 * line editing a real terminal would otherwise get from the tty line
 * discipline: character input, backspace, cursor movement, history, Ctrl+C and
 * Ctrl+L - plus the clipboard gestures (Ctrl/Cmd+C copy, Ctrl/Cmd+X cut,
 * Ctrl/Cmd+V paste, Shift+arrows to select, and a right-click Copy/Cut/Paste
 * menu) that a text field would give for free but a canvas-drawn terminal does
 * not. The clipboard is bridged through the DOM (async Clipboard API where it
 * is available, otherwise the browser's own paste event), never through
 * Electron's main-process clipboard module.
 *
 * WHY THERE IS A READLINE-LIKE EDITOR HERE.
 *
 * The session runs through PIPES, not a pty (see the header of
 * src/cmdSession.ts for why: npx installs with --ignore-scripts and a native
 * addon would be built for the wrong ABI). A pipe has no line discipline, so
 * xterm's own input is just bytes: nothing echoes them, nothing turns the
 * backspace key into an erase. This module therefore keeps a small edit buffer
 * of its own and paints the prompt + buffer after every keystroke. That is the
 * whole cost of doing without node-pty, and it is confined to this file.
 *
 * What this does NOT provide, by design: full-screen programs (vim, top,
 * less), job control and true terminal resizing. The feature targets compile
 * and build commands.
 */

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
// xterm's own stylesheet: the renderer build already runs style-loader over
// *.css (see webpack.renderer.config.ts), so importing it here is enough.
import '@xterm/xterm/css/xterm.css';

import type { CmdCompleteResult, CmdDataEvent } from './common/cmd';

/**
 * The subset of window.axle this pane needs.
 *
 * Declared locally (exactly like FilesBridge / ViewSpaceBridge elsewhere) so
 * this renderer module never imports src/preload.ts or src/common/common.ts:
 * the former is the main-process bridge module and the latter pulls in fs and
 * ssh2, neither of which may be loaded in a sandboxed renderer.
 */
interface CmdBridge {
  /**
   * Open a session. `cwd` may be a local path OR an ssh:// URL; main decides
   * which shell to start, and `modelName` tells it WHOSE skill configuration
   * holds the ssh credentials for a remote directory.
   */
  cmdStart(cwd?: string, modelName?: string): Promise<{
    ok: boolean;
    sessionId?: string;
    cwd?: string;
    shell?: string;
    error?: string;
  }>;
  cmdRun(sessionId: string, line: string, appendInput?: boolean): Promise<{ ok: boolean; error?: string }>;
  cmdInterrupt(sessionId: string): Promise<{ ok: boolean; error?: string }>;
  /**
   * Tab-complete the word at `cursor` in `line`.
   *
   * Main answers with the exact range to replace plus the candidate words:
   * only it can read PATH, and a remote session needs the host's own listing.
   */
  cmdComplete(sessionId: string, line: string, cursor?: number): Promise<CmdCompleteResult>;
  cmdStop(sessionId: string): Promise<boolean>;
  onCmdData(callback: (event: CmdDataEvent) => void): () => void;
}

/** Read the bridge (it may be undefined during early startup). */
function getBridge(): Partial<CmdBridge> | undefined {
  return (window as unknown as { axle?: Partial<CmdBridge> }).axle;
}

/**
 * Put text on the OPERATING SYSTEM clipboard.
 *
 * The same two-step idiom src/logView.ts and src/attachment.ts use, reused here
 * rather than reinvented so every copy in this window behaves alike: the async
 * Clipboard API when the renderer exposes it, and an off-screen textarea with
 * document.execCommand('copy') for a context where that API is missing or
 * refuses the write.
 *
 * Electron's `clipboard` module is NOT an option: it lives in the MAIN process
 * and is bridged to this renderer only for FILE lists
 * (axle.setClipboardFiles), not for text. Going through the DOM keeps Ctrl+C
 * synchronous, which matters inside a key handler.
 */
async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) {
    return false;
  }
  const nav = navigator as Navigator & { clipboard?: { writeText(t: string): Promise<void> } };
  if (nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the legacy path below.
    }
  }

  // Legacy fallback: a throwaway textarea the browser can copy FROM.
  const ta = document.createElement('textarea');
  ta.value = text;
  // Off-screen rather than display:none - execCommand('copy') copies the
  // SELECTION, and a display:none element cannot be selected.
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

/** Read the clipboard (async Clipboard API only; null when unavailable). */
async function readClipboardText(): Promise<string | null> {
  const nav = navigator as Navigator & { clipboard?: { readText(): Promise<string> } };
  if (!nav.clipboard || typeof nav.clipboard.readText !== 'function') {
    return null;
  }
  try {
    return await nav.clipboard.readText();
  } catch {
    // Reading needs permission / a user gesture: the caller falls back.
    return null;
  }
}

/**
 * Strip what the one-line edit buffer cannot hold: newlines and tabs collapse
 * to spaces (so a multi-line PASTE can never submit itself) and control
 * characters are dropped. Shared by typed input and pasted text so both paths
 * behave identically.
 */
function sanitizeLineText(raw: string): string {
  return raw.replace(/[\r\n\t]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
}

/**
 * True when xterm's data event carries an ESCAPE SEQUENCE rather than text.
 *
 * A terminal delivers every special key as a CSI/SS3 sequence: Delete is
 * `ESC [ 3 ~`, Ctrl+Left is `ESC [ 1 ; 5 D`, PgUp is `ESC [ 5 ~`, a function
 * key is `ESC O P`, and so on. sanitizeLineText() strips the leading ESC as a
 * control character, which silently turns those into the literal ASCII tail
 * ('[3~', '[1;5D') and types it into the command line. Anything that starts
 * with ESC and was NOT claimed by the explicit cases in the onData switch is
 * therefore dropped instead of inserted.
 */
function isEscapeSequence(raw: string): boolean {
  return raw.charCodeAt(0) === 0x1b;
}

/** Options for opening a command pane inside a view-space panel. */
export interface CmdPaneOptions {
  /** Element the pane fills (a .view-space-panel). */
  parent: HTMLElement;
  /**
   * Starting directory - the active model's working directory.
   *
   * A LOCAL path (or empty, for the app's own cwd) starts a shell on this
   * machine; an `ssh://<server>/<path>` value starts the shell ON THAT HOST
   * over SSH instead. src/cmdSession.ts decides which, so nothing about the
   * remote case is handled here.
   */
  cwd?: string;
  /**
   * Name of the model this terminal belongs to.
   *
   * Only needed for a REMOTE working directory: main resolves the ssh://
   * server name against that model's own skill configuration, so the same
   * server can have different credentials in different models.
   */
  modelName?: string;
  /**
   * Called once, after the session has started, with a short label for the tab
   * that hosts this pane (`bash`, `bash@server`, ...).
   *
   * The pane is the only place that knows which shell was actually chosen, so
   * it reports it back instead of the tab guessing from the directory.
   */
  onTitle?: (title: string) => void;
}

/** Handle returned to whoever mounted the pane (src/viewSpace.ts). */
export interface CmdPaneHandle {
  /** Tear the pane down: unsubscribe, stop the session, dispose the terminal. */
  dispose(): void;
  /** Put the keyboard back in the terminal. */
  focus(): void;
  /** Re-measure the terminal (call after the panel is shown or resized). */
  refit(): void;
}

/** Accent used for the prompt path, matching .view-space-tab.active. */
const PROMPT_PATH_COLOR = '\x1b[38;2;79;195;247m';
const DIM = '\x1b[90m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

/**
 * Open a command line pane and start its session.
 *
 * The pane builds its own wrapper (a slim header bar plus the terminal host)
 * and appends it to `parent`, so the caller only has to hand over the element a
 * view-space panel would normally be.
 */
export function openCmdPane(options: CmdPaneOptions): CmdPaneHandle {
  const bridge = getBridge();

  // ---- DOM ----
  const wrapper = document.createElement('div');
  wrapper.className = 'view-space-cmd';

  const bar = document.createElement('div');
  bar.className = 'view-space-cmd-bar';

  const cwdLabel = document.createElement('span');
  cwdLabel.className = 'view-space-cmd-cwd';
  cwdLabel.textContent = options.cwd || '';
  cwdLabel.title = options.cwd || '';

  const hintLabel = document.createElement('span');
  hintLabel.className = 'view-space-cmd-hint';
  hintLabel.textContent =
    'Ctrl+C copy/interrupt \u00b7 Ctrl+X cut \u00b7 Ctrl+V paste \u00b7 Ctrl+L clear \u00b7 \u2191\u2193 history';

  bar.appendChild(cwdLabel);
  bar.appendChild(hintLabel);

  const host = document.createElement('div');
  host.className = 'view-space-cmd-term';

  wrapper.appendChild(bar);
  wrapper.appendChild(host);
  options.parent.appendChild(wrapper);

  // ---- Terminal ----
  const term = new Terminal({
    cursorBlink: true,
    fontFamily: "'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace",
    fontSize: 13,
    lineHeight: 1.25,
    scrollback: 5000,
    // Output arrives as plain text with \n (no \r), so a newline has to return
    // the cursor to column 0 by itself.
    convertEol: true,
    theme: {
      background: '#1e1e1e',
      foreground: '#d4d4d4',
      cursor: '#4fc3f7',
      cursorAccent: '#1e1e1e',
      selectionBackground: '#2d4a5e'
    }
  });

  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);

  // ---- State ----
  let sessionId: string | null = null;
  let cwd = options.cwd || '';
  let phase: 'idle' | 'running' = 'idle';
  let disposed = false;
  let unsubscribe: (() => void) | null = null;

  // Edit buffer + history (see the header: this replaces the tty line discipline)
  let input = '';
  let cursor = 0;
  const history: string[] = [];
  let historyIndex = -1;
  let draft = '';
  /**
   * Anchor of the buffer SELECTION, or null when nothing is selected.
   *
   * The selected range is always the span between this anchor and the caret,
   * the way every other editor models it: extending with Shift+arrow moves the
   * caret and keeps the anchor, and any plain edit or movement drops it. It is
   * needed because xterm's own selection only covers what is PAINTED on the
   * screen - the line being edited lives in the buffer below, so copy/cut on it
   * has no other selection to consult.
   */
  let selAnchor: number | null = null;

  // ---- Prompt painting ----

  /**
   * Shorten a long path for the prompt, keeping the last two segments.
   *
   * An ssh:// directory is shown as '<server>:\u2026/last/two' instead of losing
   * its host: the prompt is the only place that says WHICH machine the command
   * is typed on, so the server name must survive the shortening.
   */
  const shortCwd = (): string => {
    if (!cwd) return '~';

    if (cwd.toLowerCase().indexOf('ssh://') === 0) {
      const rest = cwd.slice('ssh://'.length);
      const slash = rest.indexOf('/');
      const server = slash === -1 ? rest : rest.slice(0, slash);
      const remotePath = slash === -1 ? '/' : rest.slice(slash);
      const parts = remotePath.split('/').filter(Boolean);
      if (parts.length <= 2) {
        return server + ':' + remotePath;
      }
      return server + ':\u2026/' + parts.slice(-2).join('/');
    }

    const parts = cwd.split('/').filter(Boolean);
    if (parts.length <= 2) return cwd;
    return '\u2026/' + parts.slice(-2).join('/');
  };

  const promptText = (): string => PROMPT_PATH_COLOR + shortCwd() + RESET + DIM + ' $' + RESET + ' ';

  /** Visible width of the prompt in terminal cells (the SGR escapes take none). */
  const promptWidth = (): number => shortCwd().length + ' $ '.length;

  /**
   * Columns available on one terminal row.
   *
   * Guarded so it is never 0: an UNSIZED terminal reports cols === 0 before
   * the first fit, and every width calculation below divides by this.
   */
  const termCols = (): number => Math.max(1, term.cols || 80);

  /**
   * Terminal cell occupied by a caret `offset` visible characters into the
   * edit line.
   *
   * The line is painted from column 0, so the character just before the caret
   * lives on row floor((offset - 1) / cols). When the offset is an exact
   * multiple of the width xterm has NOT wrapped yet: the last character filled
   * the row and the cursor is parked on that row's LAST column with the wrap
   * still pending, so the column clamps to cols - 1 instead of 0. Getting that
   * right is what puts the caret on the correct cell of a full row.
   */
  const caretCell = (offset: number): { row: number; col: number } => {
    const cols = termCols();
    if (offset <= 0) {
      return { row: 0, col: 0 };
    }
    const row = Math.floor((offset - 1) / cols);
    const rem = offset % cols;
    return { row, col: rem === 0 ? cols - 1 : rem };
  };

  /**
   * Row of the edit line the terminal cursor is sitting on, counted from the
   * FIRST row of that line.
   *
   * The prompt plus the buffer wraps once it is wider than the terminal, so the
   * cursor ends up on a continuation row - and a repaint that only issues `\r`
   * followed by `\x1b[K` clears just the row it is on, leaving the wrapped rows
   * above it untouched. The line is then drawn a second time underneath the
   * stale copy, which is the "first line appears twice on every keystroke"
   * symptom.
   *
   * Every paint writes this (redrawLine and the echo fast path in insertText)
   * and every path that abandons, wipes or re-measures the line resets it, so
   * the value always describes what is actually on screen.
   */
  let paintedCaretRow = 0;

  /**
   * True while the screen cursor sits at the START of its own line.
   *
   * Every byte a command prints goes out through this module, so the tail of
   * the last chunk is what knows where the cursor ended up. The prompt is
   * painted assuming column 0 - all of the row math above measures from the
   * start of a row - so a command whose last output (or an interrupt's '^C')
   * had no trailing newline has to be given one before the prompt is drawn.
   * Without that the prompt lands mid-row and every later repaint walks up and
   * erases the wrong rows.
   */
  let outputAtLineStart = true;

  /** Strip CSI/SGR escapes so a chunk's VISIBLE tail can be inspected. */
  const stripEscapes = (raw: string): string => raw.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

  /** Record where a chunk left the cursor, ignoring escape-only chunks. */
  const trackOutputTail = (chunk: string): void => {
    const visible = stripEscapes(chunk);
    if (visible === '') {
      return;
    }
    outputAtLineStart = /[\r\n]$/.test(visible);
  };

  const writePrompt = (): void => {
    if (disposed) return;
    if (!outputAtLineStart) {
      // The line above ended without a newline (a '^C', a `printf`, a build
      // log cut short): break it so the prompt starts at column 0.
      term.write('\r\n');
    }
    term.write(promptText());
    outputAtLineStart = false;
    // A fresh prompt starts a fresh line: the cursor now sits on the prompt's
    // own row, whatever the line before it left behind.
    paintedCaretRow = caretCell(promptWidth()).row;
  };

  /**
   * The selected range of the edit buffer, or null when nothing is selected.
   *
   * The selection is the span between the anchor and the caret; an anchor that
   * sits ON the caret is no selection at all, which is what makes a plain click
   * or an arrow press (both of which drop the anchor) behave as expected.
   */
  const selectionRange = (): { start: number; end: number } | null => {
    if (selAnchor === null || selAnchor === cursor) return null;
    return {
      start: Math.min(selAnchor, cursor),
      end: Math.max(selAnchor, cursor)
    };
  };

  /** The text currently selected in the edit buffer ('' when nothing is). */
  const selectedText = (): string => {
    const sel = selectionRange();
    return sel ? input.slice(sel.start, sel.end) : '';
  };

  /** Repaint the prompt and the buffer, leaving the cursor where it belongs. */
  const redrawLine = (): void => {
    if (disposed) return;
    // The selection is drawn with reverse video (SGR 7 / 27) so the span that
    // Ctrl+C and Ctrl+X act on is visible. The escapes occupy no columns, so
    // the caret is measured from the VISIBLE width of the line.
    const sel = selectionRange();
    const body = sel
      ? input.slice(0, sel.start) +
        '\x1b[7m' +
        input.slice(sel.start, sel.end) +
        '\x1b[27m' +
        input.slice(sel.end)
      : input;

    // Go back to the FIRST row of the line that is on screen, then erase from
    // there DOWN. `\r` + `\x1b[K` only clears the row the cursor happens to sit
    // on, so once the prompt and the buffer wrapped over several terminal rows
    // the rows above kept their stale copy and the whole line was drawn again
    // underneath on every keystroke - the line appeared twice per character.
    if (paintedCaretRow > 0) {
      term.write('\x1b[' + paintedCaretRow + 'A');
    }
    term.write('\r\x1b[J' + promptText() + body);
    outputAtLineStart = false;

    // Row the cursor lands on after that write, measured from the VISIBLE width
    // (prompt included) because the prompt is part of what wraps.
    const endRow = caretCell(promptWidth() + input.length).row;
    if (cursor === input.length) {
      // Typing at the END of the line: leave the cursor where the write put it.
      // Stepping it back by hand would drop xterm's pending-wrap state and make
      // the next character jump to column 0 before the row is actually full.
      paintedCaretRow = endRow;
      return;
    }

    // The caret is INSIDE the line: move it up to its own row, then across to
    // its column. A single `CSI n D` cannot do this once the line wraps, since
    // it counts cells rather than rows.
    const cell = caretCell(promptWidth() + cursor);
    if (endRow > cell.row) {
      term.write('\x1b[' + (endRow - cell.row) + 'A');
    }
    term.write('\r');
    if (cell.col > 0) {
      term.write('\x1b[' + cell.col + 'C');
    }
    paintedCaretRow = cell.row;
  };

  const updateBar = (): void => {
    cwdLabel.textContent = cwd;
    cwdLabel.title = cwd;
  };

  // ---- Input ----

  /** Insert text at the cursor, replacing the selection when there is one. */
  const insertText = (text: string): void => {
    // A selected span is REPLACED by what is typed or pasted, the way every
    // other editor behaves; the anchor goes with it.
    const sel = selectionRange();
    if (sel) {
      input = input.slice(0, sel.start) + text + input.slice(sel.end);
      cursor = sel.start + text.length;
      selAnchor = null;
      redrawLine();
      return;
    }
    if (cursor === input.length) {
      input += text;
      cursor = input.length;
      term.write(text);
      // The echo wrapped the line on its own, so the row the terminal cursor is
      // sitting on has to follow - the next repaint walks back up from HERE.
      paintedCaretRow = caretCell(promptWidth() + input.length).row;
      return;
    }
    input = input.slice(0, cursor) + text + input.slice(cursor);
    cursor += text.length;
    redrawLine();
  };

  // ---- Clipboard ----

  /**
   * Copy whatever is selected: the edit buffer's own selection first, then
   * xterm's screen selection as a fallback so text scrolled out of the prompt
   * can be copied too. Returns false when there is nothing to copy.
   */
  const copySelection = async (): Promise<boolean> => {
    const text = selectedText() || term.getSelection();
    if (!text) {
      return false;
    }
    return writeClipboardText(text);
  };

  /**
   * Remove the selected span from the buffer WITHOUT touching the clipboard.
   * Returns false when nothing was selected. Used by Backspace / Delete, which
   * must delete the selection rather than the character beside it.
   */
  const deleteSelection = (): boolean => {
    const sel = selectionRange();
    if (!sel) {
      return false;
    }
    input = input.slice(0, sel.start) + input.slice(sel.end);
    cursor = sel.start;
    selAnchor = null;
    redrawLine();
    return true;
  };

  /** Cut the buffer selection (copy it, then delete it from the line). */
  const cutSelection = async (): Promise<boolean> => {
    const sel = selectionRange();
    if (!sel) {
      return false;
    }
    const text = input.slice(sel.start, sel.end);
    deleteSelection();
    return writeClipboardText(text);
  };

  /**
   * Apply text that arrived as a PASTE (from Ctrl/Cmd+V) to wherever it belongs:
   * the running command's stdin, or our own edit buffer. Shared with
   * pasteFromClipboard so the two paste paths cannot drift apart.
   */
  const applyPastedText = (raw: string): void => {
    const clean = sanitizeLineText(raw);
    if (!clean) {
      return;
    }
    // While a command is running the text belongs to that command's stdin, not
    // to our own edit buffer.
    if (phase === 'running') {
      if (sessionId && bridge && typeof bridge.cmdRun === 'function') {
        term.write(clean);
        void bridge.cmdRun(sessionId, clean, true);
      }
      return;
    }
    insertText(clean);
  };

  /**
   * Insert clipboard text at the cursor. Newlines and control characters are
   * flattened by sanitizeLineText, so a multi-line copy can never submit the
   * line by itself. Reading the clipboard is asynchronous: a refused read (no
   * permission, no user gesture) simply does nothing.
   */
  const pasteFromClipboard = async (): Promise<void> => {
    const text = await readClipboardText();
    if (text === null || disposed) {
      return;
    }
    applyPastedText(text);
  };

  // ---- Tab completion ----

  /**
   * The (line, caret) a candidate list was last prepared for.
   *
   * A second Tab on the SAME line and caret prints the candidates instead of
   * recomputing: that is how readline behaves, and keying it off the line itself
   * means no other edit path has to remember to reset a flag.
   */
  let tabListKey: string | null = null;

  /** The longest prefix every candidate shares ('' when they diverge at once). */
  const commonPrefix = (list: string[]): string => {
    if (list.length === 0) return '';
    let prefix = list[0];
    for (let i = 1; i < list.length; i++) {
      const other = list[i];
      let j = 0;
      while (j < prefix.length && j < other.length && prefix.charAt(j) === other.charAt(j)) {
        j += 1;
      }
      prefix = prefix.slice(0, j);
      if (prefix === '') break;
    }
    return prefix;
  };

  /** Replace the range `start..end` of the buffer with `text` and move the caret. */
  const replaceRange = (start: number, end: number, text: string): void => {
    input = input.slice(0, start) + text + input.slice(end);
    cursor = start + text.length;
    selAnchor = null;
    redrawLine();
  };

  /** Print the candidate list under the prompt, then repaint the line. */
  const printCandidates = (list: string[]): void => {
    term.write('\r\n');
    const width = Math.max(20, term.cols || 80);
    // Lay the names out in columns the way readline does: pick the column width
    // from the longest name so the listing stays readable in a narrow pane.
    const longest = list.reduce((max, name) => Math.max(max, name.length), 0);
    const colWidth = longest + 2;
    const perRow = Math.max(1, Math.floor(width / colWidth));
    for (let i = 0; i < list.length; i += perRow) {
      const row = list.slice(i, i + perRow);
      // Pad each name to the column width, except the last on a row (a trailing
      // run of spaces would only wrap the line).
      const text = row
        .map((name, index) => (index === row.length - 1 ? name : name.padEnd(colWidth, ' ')))
        .join('');
      term.write(text);
      term.write('\r\n');
    }
    // The listing left the cursor on a FRESH row (every row ended with \r\n),
    // so the repaint below starts a new line instead of walking back over the
    // candidates.
    paintedCaretRow = 0;
    // redrawLine repaints the prompt AND the buffer, so the line under the
    // listing looks exactly as it did before the Tab.
    redrawLine();
  };

  /**
   * Complete the word under the caret on Tab.
   *
   * The candidates come from main (PATH command names in command position, file
   * paths elsewhere, and over SSH for a remote session). One candidate is
   * applied outright - with a trailing space for a file, without for a directory
   * so a further Tab keeps completing inside it. Several candidates are reduced
   * to their longest common prefix, and a second Tab on an unchanged line lists
   * them, which is the behaviour of a Linux/macOS terminal.
   */
  const completeLine = async (): Promise<void> => {
    if (phase !== 'idle' || !sessionId || !bridge || typeof bridge.cmdComplete !== 'function') {
      return;
    }
    const key = input + '\u0000' + cursor;
    const listingRequested = tabListKey === key;

    let result: CmdCompleteResult;
    try {
      result = await bridge.cmdComplete(sessionId, input, cursor);
    } catch {
      return;
    }
    if (disposed || !result || !result.ok) {
      return;
    }

    // The line may have changed while the request was in flight; the returned
    // range belongs to the line that was sent, so only apply it when nothing
    // has moved. A remote listing round trip makes that a real possibility.
    if (key !== input + '\u0000' + cursor) {
      return;
    }

    const candidates = result.candidates || [];
    if (candidates.length === 0) {
      tabListKey = null;
      return;
    }

    const start = Math.max(0, Math.min(result.start, input.length));
    const end = Math.max(start, Math.min(result.end, input.length));

    if (candidates.length === 1) {
      const candidate = candidates[0];
      // A directory keeps its trailing slash and gets NO space: Tab again
      // descends into it, exactly like a terminal would.
      const isDir = candidate.endsWith('/');
      const needsSpace = !isDir && end <= input.length && input.charAt(end) !== ' ';
      replaceRange(start, end, needsSpace ? candidate + ' ' : candidate);
      tabListKey = null;
      return;
    }

    const prefix = commonPrefix(candidates);
    const typed = input.slice(start, end);

    if (prefix.length > typed.length) {
      // Extend to what all candidates agree on; a further Tab narrows it down.
      replaceRange(start, end, prefix);
      tabListKey = null;
      return;
    }

    if (!listingRequested) {
      // First Tab with nothing to add: remember this line so the next Tab on it
      // lists the candidates rather than doing the same work again.
      tabListKey = key;
      return;
    }

    tabListKey = null;
    printCandidates(candidates);
  };

  /** Submit the buffer as one command line. */
  const submit = (): void => {
    const line = input;
    input = '';
    cursor = 0;
    selAnchor = null;
    historyIndex = -1;
    draft = '';
    term.write('\r\n');
    outputAtLineStart = true;
    // The submitted line is behind us now: the cursor is on a fresh row, so the
    // next repaint must not walk back up over the command that was just run.
    paintedCaretRow = 0;

    if (line.trim() !== '') {
      if (history.length === 0 || history[history.length - 1] !== line) {
        history.push(line);
      }
      if (history.length > 200) {
        history.shift();
      }
    }

    void runLine(line);
  };

  /** Hand one line to main and wait for its exit event. */
  const runLine = async (line: string): Promise<void> => {
    if (!sessionId) {
      term.write(DIM + 'No command session is running.' + RESET + '\r\n');
      writePrompt();
      return;
    }
    if (line.trim() === '') {
      writePrompt();
      return;
    }
    if (!bridge || typeof bridge.cmdRun !== 'function') {
      term.write(RED + 'The command line bridge is unavailable.' + RESET + '\r\n');
      writePrompt();
      return;
    }

    phase = 'running';
    try {
      const result = await bridge.cmdRun(sessionId, line);
      if (!result || !result.ok) {
        if (result && result.error) {
          term.write(RED + result.error + RESET + '\r\n');
        }
        phase = 'idle';
        writePrompt();
      }
    } catch (error) {
      term.write(RED + (error instanceof Error ? error.message : String(error)) + RESET + '\r\n');
      phase = 'idle';
      writePrompt();
    }
  };

  // ---- Session events ----

  const handleEvent = (event: CmdDataEvent): void => {
    if (!event || disposed || event.sessionId !== sessionId) return;

    switch (event.type) {
      case 'data':
        if (event.data) {
          term.write(event.data);
          // Remember where this chunk left the screen cursor: a chunk that does
          // not end in a newline means the next prompt must break the line first.
          trackOutputTail(event.data);
        }
        return;

      case 'clear':
        // A `clear` built-in: wipe the screen the way a terminal would.
        term.write('\x1b[2J\x1b[H');
        outputAtLineStart = true;
        // The cursor is at the top-left now, so there is no painted line above
        // it to walk back up over.
        paintedCaretRow = 0;
        return;

      case 'cwd':
        if (event.cwd) {
          cwd = event.cwd;
          updateBar();
        }
        return;

      case 'error':
        if (event.message) {
          term.write(RED + event.message + RESET + '\r\n');
          outputAtLineStart = true;
        }
        return;

      case 'exit': {
        phase = 'idle';
        if (typeof event.code === 'number' && event.code !== 0) {
          term.write(DIM + '[exit ' + event.code + ']' + RESET + '\r\n');
        }
        writePrompt();
        term.focus();
        return;
      }

      default:
        return;
    }
  };

  // ---- Keystrokes ----

  term.onData((raw: string): void => {
    if (disposed) return;

    // A command is running: only Ctrl+C and input aimed at the command's stdin
    // mean anything, because a pipe gives us no prompt of our own.
    if (phase === 'running') {
      if (raw === '\u0003') {
        term.write('^C');
        outputAtLineStart = false;
        if (sessionId && bridge && typeof bridge.cmdInterrupt === 'function') {
          void bridge.cmdInterrupt(sessionId);
        }
        return;
      }
      if (sessionId && bridge && typeof bridge.cmdRun === 'function') {
        // Enter forwards as an empty string (main turns it into a newline);
        // any other keystroke is written to the child's stdin verbatim, which
        // is enough to answer a `[y/N]` prompt.
        const payload = raw === '\r' || raw === '\n' ? '' : raw;
        term.write(payload);
        void bridge.cmdRun(sessionId, payload, true);
      }
      return;
    }

    switch (raw) {
      case '\r':
      case '\n':
        submit();
        return;

      case '\u007f': // DEL
      case '\b': // BS
        // A selection is deleted as a whole; otherwise one character before the
        // caret, exactly as this handler always did for both keys.
        if (deleteSelection()) {
          return;
        }
        if (cursor > 0) {
          input = input.slice(0, cursor - 1) + input.slice(cursor);
          cursor -= 1;
          redrawLine();
        }
        return;

      case '\u001b[3~': // Delete (FORWARD)
        // The same rule as Backspace, but the character AFTER the caret goes.
        // Handled explicitly because an escape the switch does not claim falls
        // into `default:` below and would type its '[3~' tail into the buffer.
        if (deleteSelection()) {
          return;
        }
        if (cursor < input.length) {
          input = input.slice(0, cursor) + input.slice(cursor + 1);
          redrawLine();
        }
        return;

      case '\u0003': // Ctrl+C with nothing running: drop the line, new prompt
        term.write('^C\r\n');
        input = '';
        cursor = 0;
        selAnchor = null;
        historyIndex = -1;
        draft = '';
        // The dropped line is behind us: the prompt below starts on a fresh row,
        // so there is no painted line above it to walk back up over.
        paintedCaretRow = 0;
        outputAtLineStart = true;
        writePrompt();
        return;

      case '\u000c': // Ctrl+L: clear the screen and repaint the line at the top
        term.write('\x1b[2J\x1b[H');
        // The screen is blank and the cursor is at the top-left, so the repaint
        // below draws the line from scratch rather than over the old one.
        paintedCaretRow = 0;
        outputAtLineStart = true;
        redrawLine();
        return;

      case '\t': // Tab: complete the word under the caret (see completeLine)
        void completeLine();
        return;

      case '\u0001': // Ctrl+A
      case '\u001b[H': // Home
      case '\u001b[1~':
        selAnchor = null;
        cursor = 0;
        redrawLine();
        return;

      case '\u0005': // Ctrl+E
      case '\u001b[F': // End
      case '\u001b[4~':
        selAnchor = null;
        cursor = input.length;
        redrawLine();
        return;

      case '\u0015': // Ctrl+U: clear the line
        input = '';
        cursor = 0;
        selAnchor = null;
        redrawLine();
        return;

      // A PLAIN arrow (Shift+arrow is consumed by the custom key handler and
      // never reaches this switch) collapses any selection first, then moves
      // the caret one cell from the selection's edge - the behaviour every
      // other editor has.
      case '\u001b[D': { // Left
        const selL = selectionRange();
        selAnchor = null;
        if (selL) {
          cursor = selL.start;
          redrawLine();
          return;
        }
        if (cursor > 0) {
          cursor -= 1;
          redrawLine();
        }
        return;
      }

      case '\u001b[C': { // Right
        const selR = selectionRange();
        selAnchor = null;
        if (selR) {
          cursor = selR.end;
          redrawLine();
          return;
        }
        if (cursor < input.length) {
          cursor += 1;
          redrawLine();
        }
        return;
      }

      case '\u001b[A': { // Up: older history
        if (history.length === 0) return;
        if (historyIndex === -1) {
          draft = input;
          historyIndex = history.length - 1;
        } else if (historyIndex > 0) {
          historyIndex -= 1;
        }
        input = history[historyIndex];
        cursor = input.length;
        selAnchor = null;
        redrawLine();
        return;
      }

      case '\u001b[B': { // Down: newer history, then back to the draft
        if (historyIndex === -1) return;
        if (historyIndex < history.length - 1) {
          historyIndex += 1;
          input = history[historyIndex];
        } else {
          historyIndex = -1;
          input = draft;
        }
        cursor = input.length;
        selAnchor = null;
        redrawLine();
        return;
      }

      default: {
        // An escape sequence the switch above does not claim (Delete, PgUp,
        // Ctrl/Alt+arrow, a function key, ...) is NOT text: dropping its ESC
        // would leave the '[3~'-style tail behind and type that into the line.
        if (isEscapeSequence(raw)) {
          return;
        }
        // Printable text (a keystroke, or a whole paste delivered by the
        // browser's own paste event). Newlines inside a paste become spaces so
        // a multi-line paste can never submit itself.
        const text = sanitizeLineText(raw);
        if (text) {
          insertText(text);
        }
        return;
      }
    }
  });

  // ---- Selection, clipboard shortcuts and context menu ----

  /**
   * Move the caret, optionally EXTENDING the selection instead of collapsing it.
   *
   * A plain move drops the anchor (that is what makes an arrow press clear a
   * highlight) while an extending move keeps it, so Shift+arrow grows the span
   * between the anchor and the caret - the same model the rest of the app uses.
   */
  const setCaret = (pos: number, extendSelection: boolean): void => {
    const next = Math.max(0, Math.min(input.length, pos));
    const needPaint =
      next !== cursor ||
      (!extendSelection && selAnchor !== null) ||
      (extendSelection && selAnchor === null);
    if (extendSelection) {
      if (selAnchor === null) {
        selAnchor = cursor;
      }
    } else {
      selAnchor = null;
    }
    cursor = next;
    if (needPaint) {
      redrawLine();
    }
  };

  /** The open Copy / Cut / Paste menu, and how to undo the listeners it added. */
  let cmdMenuEl: HTMLElement | null = null;
  let cmdMenuCleanup: (() => void) | null = null;

  /** Remove the menu if it is open. Returns true when it actually was. */
  const hideCmdMenu = (): boolean => {
    const wasOpen = cmdMenuEl !== null;
    if (cmdMenuCleanup) {
      cmdMenuCleanup();
      cmdMenuCleanup = null;
    }
    if (cmdMenuEl && cmdMenuEl.parentNode) {
      cmdMenuEl.parentNode.removeChild(cmdMenuEl);
    }
    cmdMenuEl = null;
    return wasOpen;
  };

  /**
   * Open the Copy / Cut / Paste menu at the pointer.
   *
   * Entries that cannot apply are DISABLED rather than hidden, so the menu
   * always shows the same three actions: Copy and Cut need a selection, Paste
   * needs nothing at all.
   */
  const showCmdMenu = (ev: MouseEvent): void => {
    hideCmdMenu();
    if (disposed) return;
    const hasSelection = selectionRange() !== null || term.hasSelection();

    const menu = document.createElement('div');
    menu.className = 'cmd-pane-menu';
    menu.setAttribute('role', 'menu');

    const addItem = (
      label: string,
      hint: string,
      enabled: boolean,
      action: () => void
    ): void => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'cmd-pane-menu-item';
      item.textContent = label;
      item.title = hint;
      item.setAttribute('role', 'menuitem');
      if (!enabled) {
        item.disabled = true;
        item.classList.add('disabled');
      } else {
        item.addEventListener('click', (e: MouseEvent) => {
          e.stopPropagation();
          hideCmdMenu();
          action();
          // The clicked button is gone with the menu, so focus would sit on
          // document.body: hand the keyboard back to the terminal or the next
          // keystroke would be swallowed.
          term.focus();
        });
      }
      menu.appendChild(item);
    };

    addItem(
      'Copy',
      hasSelection ? 'Copy the selected text' : 'Select part of the line first',
      hasSelection,
      () => {
        void copySelection();
      }
    );

    addItem(
      'Cut',
      hasSelection ? 'Cut the selected text' : 'Select part of the line first',
      hasSelection,
      () => {
        void cutSelection();
      }
    );

    addItem('Paste', 'Paste the clipboard into the command line', true, () => {
      void pasteFromClipboard();
    });

    // Fixed to the VIEWPORT, so the menu is never clipped by the pane's own
    // overflow:hidden (the terminal host clips its children).
    document.body.appendChild(menu);
    cmdMenuEl = menu;

    const pad = 4;
    const rect = menu.getBoundingClientRect();
    let left = ev.clientX;
    let top = ev.clientY;
    if (left + rect.width > window.innerWidth - pad) {
      left = window.innerWidth - rect.width - pad;
    }
    if (top + rect.height > window.innerHeight - pad) {
      top = window.innerHeight - rect.height - pad;
    }
    menu.style.left = Math.max(pad, left) + 'px';
    menu.style.top = Math.max(pad, top) + 'px';

    // Dismiss on an outside press, Escape, a scroll, a resize or a lost focus.
    const onDown = (e: MouseEvent): void => {
      if (cmdMenuEl && !cmdMenuEl.contains(e.target as Node)) {
        hideCmdMenu();
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (hideCmdMenu()) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const onAway = (): void => {
      hideCmdMenu();
    };
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('scroll', onAway, true);
    window.addEventListener('resize', onAway, false);
    window.addEventListener('blur', onAway, false);

    cmdMenuCleanup = () => {
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('scroll', onAway, true);
      window.removeEventListener('resize', onAway, false);
      window.removeEventListener('blur', onAway, false);
    };
  };

  // Right-click opens the Copy / Cut / Paste menu. Registered in the CAPTURE
  // phase so it runs before xterm's own contextmenu handler (which would
  // otherwise move its helper textarea and select the word under the pointer).
  host.addEventListener(
    'contextmenu',
    (ev: MouseEvent) => {
      if (disposed) return;
      ev.preventDefault();
      ev.stopPropagation();
      showCmdMenu(ev);
    },
    true
  );

  // A NATIVE paste (a menu role accelerator, Shift+Insert handled by the
  // browser, an IME commit, ...) is taken over in the CAPTURE phase: xterm's
  // own paste listener calls stopPropagation, so without capturing first the
  // text would go through xterm's data path instead of this pane's buffer.
  host.addEventListener(
    'paste',
    (ev: ClipboardEvent) => {
      if (disposed) return;
      const text = ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
      if (!text) return;
      ev.preventDefault();
      ev.stopPropagation();
      applyPastedText(text);
    },
    true
  );

  // Clipboard chords, handled BEFORE xterm turns them into control bytes.
  //
  // xterm maps Ctrl+letter to the matching C0 code and preventDefaults the
  // event, so without this hook Ctrl+V arrived as 0x16 (and was dropped) and
  // the clipboard was never touched at all. Returning false keeps xterm from
  // emitting anything for the chord.
  term.attachCustomKeyEventHandler((ev: KeyboardEvent): boolean => {
    if (disposed) {
      return true;
    }
    const isKeyDown = ev.type === 'keydown';
    const mod = ev.ctrlKey || ev.metaKey;
    const key = ev.key.toLowerCase();

    // Ctrl/Cmd+V: paste into the line.
    //
    // Deliberately NOT preventDefault()ed. Reading the clipboard
    // programmatically needs a permission this sandboxed renderer may not hold,
    // while the browser's own paste EVENT always carries the data - so the key
    // is only stopped from reaching xterm (which would otherwise turn it into a
    // literal 0x16) and the capture-phase 'paste' listener below does the
    // insert. src/vimTextPane.ts bridges the clipboard the same way.
    if (mod && !ev.altKey && key === 'v') {
      return false;
    }

    // Ctrl/Cmd+X: cut the selection.
    if (mod && !ev.altKey && key === 'x') {
      if (isKeyDown) {
        ev.preventDefault();
        void cutSelection();
      }
      return false;
    }

    // Ctrl/Cmd+C: copy the selection. Two cases keep the old behaviour:
    //   - a command is RUNNING, where Ctrl+C is the interrupt and has to reach
    //     onData (which forwards it to main);
    //   - nothing is selected, where Ctrl+C still drops the line.
    if (mod && !ev.altKey && key === 'c') {
      if (phase === 'running') {
        return true;
      }
      if (selectionRange() === null && !term.hasSelection()) {
        return true;
      }
      if (isKeyDown) {
        ev.preventDefault();
        void copySelection();
      }
      return false;
    }

    // Shift+Insert pastes and Ctrl+Insert copies, the terminal conventions.
    if (mod && !ev.shiftKey && key === 'insert') {
      if (isKeyDown) {
        ev.preventDefault();
        void copySelection();
      }
      return false;
    }
    if (ev.shiftKey && !mod && key === 'insert') {
      if (isKeyDown) {
        ev.preventDefault();
        void pasteFromClipboard();
      }
      return false;
    }

    // Tab completes the word under the caret.
    //
    // Handled HERE rather than only in onData: xterm does not reliably turn Tab
    // into a data event, and without preventDefault the browser would move the
    // FOCUS out of the terminal instead. This is the one key that must work the
    // same as it does in a Linux/macOS terminal.
    if (isKeyDown && ev.key === 'Tab' && !mod && !ev.altKey) {
      if (phase === 'running') {
        // A running command owns stdin: let Tab through to it unchanged.
        return true;
      }
      ev.preventDefault();
      void completeLine();
      return false;
    }

    // Shift+arrows / Shift+Home / Shift+End extend the buffer selection. A
    // PLAIN arrow never gets here: it falls through to onData, which collapses
    // the selection and moves the caret.
    if (isKeyDown && ev.shiftKey && !mod && !ev.altKey && phase !== 'running') {
      switch (ev.key) {
        case 'ArrowLeft':
          ev.preventDefault();
          setCaret(cursor - 1, true);
          return false;
        case 'ArrowRight':
          ev.preventDefault();
          setCaret(cursor + 1, true);
          return false;
        case 'Home':
          ev.preventDefault();
          setCaret(0, true);
          return false;
        case 'End':
          ev.preventDefault();
          setCaret(input.length, true);
          return false;
        default:
          break;
      }
    }

    return true;
  });

  // ---- Sizing ----

  const safeFit = (): void => {
    if (disposed) return;
    if (host.clientWidth === 0 || host.clientHeight === 0) return;
    try {
      fit.fit();
    } catch {
      // The terminal may not be measurable yet; the next resize retries.
      return;
    }
    // A resize changes how many columns a row holds, so the line on screen may
    // have re-wrapped. Re-derive the row the cursor sits on from the new column
    // count, or the next repaint would walk up the wrong number of rows and
    // leave - or erase - text that does not belong to this line.
    paintedCaretRow = caretCell(promptWidth() + cursor).row;
  };

  let observer: ResizeObserver | null = null;
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(() => safeFit());
    observer.observe(host);
  }

  // ---- Boot ----

  void (async (): Promise<void> => {
    if (!bridge || typeof bridge.cmdStart !== 'function') {
      term.write(RED + 'The command line bridge is unavailable.' + RESET + '\r\n');
      return;
    }

    if (typeof bridge.onCmdData === 'function') {
      unsubscribe = bridge.onCmdData(handleEvent);
    }

    let started: Awaited<ReturnType<CmdBridge['cmdStart']>>;
    try {
      started = await bridge.cmdStart(options.cwd, options.modelName);
    } catch (error) {
      term.write(RED + (error instanceof Error ? error.message : String(error)) + RESET + '\r\n');
      return;
    }

    // The pane may have been closed while the session was starting.
    if (disposed) {
      if (started && started.sessionId && bridge && typeof bridge.cmdStop === 'function') {
        void bridge.cmdStop(started.sessionId);
      }
      return;
    }

    if (!started || !started.ok || !started.sessionId) {
      term.write(
        RED + ((started && started.error) || 'Unable to start the command session.') + RESET + '\r\n'
      );
      return;
    }

    sessionId = started.sessionId;
    cwd = started.cwd || cwd;
    updateBar();

    // Tell the hosting tab which shell it got. The value is the session's own
    // description ('bash (rc loaded)', 'bash (remote: server)', ...), so a
    // remote command line is labelled as remote without the tab inspecting the
    // directory itself.
    if (options.onTitle) {
      try {
        options.onTitle(started.shell || 'sh');
      } catch {
        // A failed label must never break the session.
      }
    }

    safeFit();
    term.writeln(
      DIM + 'Open-Axle command line \u2014 ' + (started.shell || 'sh') + ' (pipes)' + RESET
    );
    writePrompt();
    term.focus();
  })();

  // ---- Handle ----

  return {
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      // The Copy/Cut/Paste menu lives on document.body, not inside this pane,
      // so it has to be taken down explicitly when the tab closes.
      hideCmdMenu();
      if (observer) {
        try {
          observer.disconnect();
        } catch {
          // Nothing to release.
        }
        observer = null;
      }
      if (unsubscribe) {
        try {
          unsubscribe();
        } catch {
          // The listener is already gone.
        }
        unsubscribe = null;
      }
      const id = sessionId;
      sessionId = null;
      if (id && bridge && typeof bridge.cmdStop === 'function') {
        void bridge.cmdStop(id);
      }
      try {
        term.dispose();
      } catch {
        // Disposal is best effort.
      }
      wrapper.remove();
    },
    focus: (): void => {
      if (!disposed) {
        term.focus();
      }
    },
    refit: (): void => {
      safeFit();
    }
  };
}
