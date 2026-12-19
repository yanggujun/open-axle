/**
 * cmdPane.ts - the RENDERER half of the embedded command line.
 *
 * A plain xterm.js Terminal (plus the fit addon) wired to the IPC session that
 * src/cmdSession.ts owns in main. It renders the output stream and supplies the
 * line editing a real terminal would otherwise get from the tty line
 * discipline: character input, backspace, cursor movement, history, Ctrl+C and
 * Ctrl+L.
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

import type { CmdDataEvent } from './common/cmd';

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
  cmdStop(sessionId: string): Promise<boolean>;
  onCmdData(callback: (event: CmdDataEvent) => void): () => void;
}

/** Read the bridge (it may be undefined during early startup). */
function getBridge(): Partial<CmdBridge> | undefined {
  return (window as unknown as { axle?: Partial<CmdBridge> }).axle;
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
  hintLabel.textContent = 'Ctrl+C interrupt \u00b7 Ctrl+L clear \u00b7 \u2191\u2193 history';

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

  const writePrompt = (): void => {
    if (disposed) return;
    term.write(promptText());
  };

  /** Repaint the prompt and the buffer, leaving the cursor where it belongs. */
  const redrawLine = (): void => {
    if (disposed) return;
    term.write('\r\x1b[K' + promptText() + input);
    const back = input.length - cursor;
    if (back > 0) {
      term.write('\x1b[' + back + 'D');
    }
  };

  const updateBar = (): void => {
    cwdLabel.textContent = cwd;
    cwdLabel.title = cwd;
  };

  // ---- Input ----

  /** Insert text at the cursor, echoing only what changes. */
  const insertText = (text: string): void => {
    if (cursor === input.length) {
      input += text;
      cursor = input.length;
      term.write(text);
      return;
    }
    input = input.slice(0, cursor) + text + input.slice(cursor);
    cursor += text.length;
    redrawLine();
  };

  /** Submit the buffer as one command line. */
  const submit = (): void => {
    const line = input;
    input = '';
    cursor = 0;
    historyIndex = -1;
    draft = '';
    term.write('\r\n');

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
        }
        return;

      case 'clear':
        // A `clear` built-in: wipe the screen the way a terminal would.
        term.write('\x1b[2J\x1b[H');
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
        if (cursor > 0) {
          input = input.slice(0, cursor - 1) + input.slice(cursor);
          cursor -= 1;
          redrawLine();
        }
        return;

      case '\u0003': // Ctrl+C with nothing running: drop the line, new prompt
        term.write('^C\r\n');
        input = '';
        cursor = 0;
        historyIndex = -1;
        draft = '';
        writePrompt();
        return;

      case '\u000c': // Ctrl+L: clear the screen and repaint the line at the top
        term.write('\x1b[2J\x1b[H');
        redrawLine();
        return;

      case '\u0001': // Ctrl+A
      case '\u001b[H': // Home
      case '\u001b[1~':
        cursor = 0;
        redrawLine();
        return;

      case '\u0005': // Ctrl+E
      case '\u001b[F': // End
      case '\u001b[4~':
        cursor = input.length;
        redrawLine();
        return;

      case '\u0015': // Ctrl+U: clear the line
        input = '';
        cursor = 0;
        redrawLine();
        return;

      case '\u001b[D': // Left
        if (cursor > 0) {
          cursor -= 1;
          redrawLine();
        }
        return;

      case '\u001b[C': // Right
        if (cursor < input.length) {
          cursor += 1;
          redrawLine();
        }
        return;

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
        redrawLine();
        return;
      }

      default: {
        // Printable text (a keystroke or a whole paste). Newlines inside a paste
        // become spaces so a multi-line paste can never submit itself.
        const text = raw.replace(/[\r\n\t]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '');
        if (text) {
          insertText(text);
        }
        return;
      }
    }
  });

  // ---- Sizing ----

  const safeFit = (): void => {
    if (disposed) return;
    if (host.clientWidth === 0 || host.clientHeight === 0) return;
    try {
      fit.fit();
    } catch {
      // The terminal may not be measurable yet; the next resize retries.
    }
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
