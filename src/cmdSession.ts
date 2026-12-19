/**
 * cmdSession.ts - the MAIN-process half of the embedded command line.
 *
 * The renderer is sandboxed (contextIsolation: true, nodeIntegration: false),
 * so it cannot spawn a process. This module owns the processes and streams
 * their output back over IPC; src/cmdPane.ts is the xterm.js frontend.
 *
 * WHY PIPES AND NOT A PTY.
 *
 * This feature exists to run COMPILE / BUILD commands inside the app, and the
 * app is distributed through `npx open-axle` / `npm i -g open-axle`, where the
 * tarball carries no node_modules and installs with --ignore-scripts. A native
 * addon such as node-pty is compiled against a specific NODE_MODULE_VERSION,
 * so an npx install would ship a binary built for the consumer's Node while the
 * app loads it under Electron's ABI - and it would demand a C++ toolchain on
 * every machine. None of that is needed here: a build command only needs its
 * stdout/stderr read and its exit status observed, which plain pipes do.
 *
 * The trade-off is that there is NO terminal line discipline, so the small set
 * of things a shell does for you are done here instead:
 *
 *   - `cd` / `export` / `clear` are BUILT-INS. Each command is its own
 *     process, so a `cd` performed by a child would die with it. Handling the
 *     three commands in-process is what makes the working directory and the
 *     environment persist from one prompt to the next.
 *   - Interrupting is a real SIGINT to the command's PROCESS GROUP (the child
 *     is spawned detached on POSIX), so Ctrl+C kills a build's whole process
 *     tree the way a terminal would, instead of only the shell's child.
 */

import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { CmdDataEvent, CmdRunResult, CmdStartResult } from './common/cmd';

/** Where the manager pushes session events (main.ts wires this to IPC). */
export type CmdEventSink = (event: CmdDataEvent) => void;

/** POSIX gets a detached process group + real signal delivery. */
const IS_POSIX = process.platform !== 'win32';

/** How much output a single command may stream before being cut off. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/** One live command session: its directory, environment and running child. */
interface SessionState {
  id: string;
  /** Current working directory, kept absolute and LOCAL. */
  cwd: string;
  /** Previous directory, for `cd -`. */
  previousCwd: string;
  /** Environment for the next spawned command (kept across commands). */
  env: NodeJS.ProcessEnv;
  /** The command currently running, or null when the prompt is free. */
  child: ChildProcess | null;
  /** Set when the last interrupt was a user Ctrl+C. */
  interrupted: boolean;
  /** Bytes already streamed for the running command (output cap). */
  streamed: number;
}

/**
 * Pick the shell commands are run with.
 *
 * The user's own $SHELL first so their PATH/flags behave as expected, then the
 * usual POSIX fallbacks. `-c <line>` is understood by every one of them.
 */
function resolveShell(): string {
  const candidates: string[] = [];
  if (process.env.SHELL) {
    candidates.push(process.env.SHELL);
  }
  // bash comes BEFORE zsh here because bash is the shell whose rc file this
  // module knows how to load (see shellFlags below); it only matters when
  // $SHELL is unset, since a configured login shell always wins above.
  candidates.push('/bin/bash', '/bin/zsh', '/bin/sh');

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Unreadable candidate: try the next one.
    }
  }

  if (IS_POSIX) {
    return '/bin/sh';
  }
  return process.env.ComSpec || 'cmd.exe';
}

/**
 * rc files that must exist before the shell is started as an INTERACTIVE shell.
 *
 * An interactive shell is what makes bash read ~/.bashrc at all: the standard
 * guard at the top of every distribution's bashrc
 *
 *     case $- in *i*) ;; *) return;; esac
 *
 * makes a non-interactive shell (`bash -c`, which is what this module used to
 * spawn) return before the first alias, PATH edit or exported variable. That is
 * why a command run from the app did not see the very environment the user's
 * own terminal shows.
 *
 * NOTE -i AND NOT -l. A LOGIN shell reads the PROFILE files (~/.bash_profile,
 * ~/.bash_login, ~/.profile) and, unlike an interactive non-login shell, does
 * NOT read ~/.bashrc itself; with no profile file present at all it reads
 * nothing, so `bash -l -i -c` actually LOST the rc file this is meant to load.
 * Both cases were measured before this code was written: `-i -c` reported the
 * rc-defined variable, `-l -i -c` reported it unset.
 *
 * zsh is treated more carefully: it prints a first-run configuration prompt
 * ('This is the ZSH installation wizard') when started interactively and no
 * ~/.zshrc exists, which over a pipe would hang the session. So it is started
 * interactively ONLY when the rc file is already there.
 */
const SHELL_RC_FILES: Record<string, string[]> = {
  bash: ['.bashrc'],
  zsh: ['.zshrc'],
  sh: [],
  dash: []
};

/** True when this shell has one of its rc files in the home directory. */
function hasRcFile(shellName: string): boolean {
  const files = SHELL_RC_FILES[shellName] || [];
  if (files.length === 0) {
    return false;
  }
  for (const name of files) {
    try {
      if (fs.existsSync(path.join(os.homedir(), name))) {
        return true;
      }
    } catch {
      // Unreadable home directory: treat as absent.
    }
  }
  return false;
}

/**
 * Flags that run `line` through the shell WITHOUT skipping its rc file.
 *
 * Returns the arguments to place BEFORE '-c': '-i' when the shell's rc file is
 * present, an empty list otherwise. Every other shell (and every POSIX shell
 * without an rc file) keeps the old, plain behaviour, so nothing about this
 * feature depends on a file the user may not have.
 */
function shellFlags(shell: string, line: string): string[] {
  const shellName = path.basename(shell).replace(/^[-]/, '').toLowerCase();
  const flags: string[] = [];

  if (IS_POSIX && hasRcFile(shellName)) {
    flags.push('-i');
  }

  flags.push('-c', line);
  return flags;
}

/**
 * Lines an INTERACTIVE shell prints on stderr when it has no terminal.
 *
 * `bash -i` over a pipe announces that it could not take control of a terminal
 * before running the command:
 *
 *     bash: cannot set terminal process group (-1): Inappropriate ioctl ...
 *     bash: no job control in this shell
 *
 * They are noise about THIS process, not output of the command, and they would
 * otherwise open every build log with two lines of alarming text. They are
 * filtered out on stderr ONLY (a build that legitimately printed the same words
 * to stdout is untouched).
 */
const STARTUP_NOISE_PATTERNS: RegExp[] = [
  /^bash: cannot set terminal process group/i,
  /^bash: no job control in this shell/i,
  /^bash: \/dev\/tty: /i,
  /^zsh: can't set tty pgrp/i
];

/** True when a stderr line is one of the interactive-startup complaints. */
function isStartupNoise(line: string): boolean {
  const trimmed = line.replace(/\r$/, '').trim();
  if (!trimmed) {
    return false;
  }
  for (const pattern of STARTUP_NOISE_PATTERNS) {
    if (pattern.test(trimmed)) {
      return true;
    }
  }
  return false;
}

/** Human-readable description of the shell and whether its rc file loaded. */
function describeShell(shell: string): string {
  const shellName = path.basename(shell).replace(/^[-]/, '').toLowerCase();
  return hasRcFile(shellName) ? shellName + ' (rc loaded)' : shellName;
}

/** Strip one layer of surrounding quotes from an argument. */
function stripQuotes(raw: string): string {
  const text = raw.trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return text.slice(1, -1);
    }
  }
  return text;
}

/**
 * True when a line contains shell syntax that makes it MORE than one command.
 *
 * The built-ins below (cd / export / clear) are handled in this process instead
 * of being spawned, so they must only ever look at a line that is EXACTLY that
 * one command. Without this test `cd /tmp && pwd` matched the cd pattern and the
 * whole tail was read as a directory name ('/tmp && pwd'), which is how a
 * compound command was reported as a missing directory instead of running.
 *
 * A line carrying any of these operators therefore goes to the shell, and the
 * built-ins only ever see a single plain word after the command name.
 */
function hasShellOperator(line: string): boolean {
  return /[;&|<>`\n]|\$\(/.test(line);
}

/** Expand a leading ~ against the home directory. */
function expandHome(raw: string): string {
  if (raw === '~') {
    return os.homedir();
  }
  if (raw.startsWith('~/') || raw.startsWith('~' + path.sep)) {
    return path.join(os.homedir(), raw.slice(1));
  }
  return raw;
}

/** True when `dir` exists and is a directory. */
function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Owns every command session of the application.
 *
 * A session is deliberately cheap: it is only a working directory, an
 * environment and (at most) one running child. The renderer asks for one when
 * the cmd view is first shown and releases it when the view is left, so nothing
 * survives a model switch or a working-directory change.
 */
export class CmdSessionManager {
  private readonly sessions = new Map<string, SessionState>();
  private readonly sink: CmdEventSink;

  constructor(sink: CmdEventSink) {
    this.sink = sink;
  }

  /**
   * Open a session rooted at `requestedCwd` (the active model's working dir).
   *
   * Only LOCAL directories are supported: an ssh:// working directory has no
   * local process to start, so it is refused with a clear message instead of
   * silently running the build in the wrong place.
   */
  start(requestedCwd?: string): CmdStartResult {
    const raw = (requestedCwd || '').trim();
    if (raw.toLowerCase().startsWith('ssh://')) {
      return {
        ok: false,
        error: 'The command line runs LOCAL commands only; the working directory is remote.'
      };
    }

    let cwd = process.cwd();
    if (raw) {
      try {
        cwd = path.resolve(expandHome(raw));
      } catch {
        cwd = process.cwd();
      }
    }

    if (!isDirectory(cwd)) {
      return { ok: false, error: 'Not a directory: ' + cwd };
    }

    const id = crypto.randomUUID();
    const session: SessionState = {
      id,
      cwd,
      previousCwd: cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      },
      child: null,
      interrupted: false,
      streamed: 0
    };
    this.sessions.set(id, session);

    // The shell string tells the pane whether the user's rc file is in effect
    // ('bash (rc loaded)' vs a plain 'bash'), which is the one thing that
    // cannot be seen from the prompt itself.
    return { ok: true, sessionId: id, cwd, shell: describeShell(resolveShell()) };
  }

  /**
   * Submit one input line to a session.
   *
   * With `appendInput` the text is written to the STDIN of the command that is
   * already running (a prompt the command is waiting on) instead of starting a
   * new one; that is the extent of the interactivity pipes allow, and it is
   * enough for the occasional `Are you sure? [y/N]`.
   */
  run(sessionId: string, line: string, appendInput = false): CmdRunResult {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'Command session not found.' };
    }

    // Raw stdin for a command that is WAITING on input. The text arrives as
    // keystrokes and is forwarded verbatim, so an empty line - the user pressing
    // Enter at a `[y/N]` prompt - has to become a bare newline instead of being
    // stripped away by the trailing-newline cleanup the command path needs.
    if (appendInput) {
      if (!session.child || !session.child.stdin || session.child.stdin.destroyed) {
        return { ok: false, error: 'No running command is waiting for input.' };
      }
      const raw = line || '';
      session.child.stdin.write(raw === '' ? '\n' : raw.replace(/\r\n/g, '\n'));
      return { ok: true };
    }

    const text = (line || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');

    if (session.child) {
      return {
        ok: false,
        error: 'A command is still running. Press Ctrl+C to interrupt it.'
      };
    }

    const trimmed = text.trim();
    if (trimmed === '') {
      return { ok: true };
    }

    if (this.runBuiltin(session, trimmed)) {
      // A built-in never spawns a child, so the pane would otherwise wait
      // forever for the 'exit' event that ends its 'running' phase and keep
      // refusing further input. Report a successful completion here.
      this.sink({ sessionId: session.id, type: 'exit', code: 0 });
      return { ok: true };
    }

    return this.spawnCommand(session, text);
  }

  /**
   * Send SIGINT to the running command's process group (Ctrl+C).
   *
   * The child was spawned detached on POSIX, so its pid is also its process
   * group id: signalling -pid reaches the whole tree a build may have spawned,
   * which is what stops a watcher left behind by the shell.
   */
  interrupt(sessionId: string): CmdRunResult {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'Command session not found.' };
    }

    const child = session.child;
    if (!child || typeof child.pid !== 'number') {
      return { ok: true };
    }

    session.interrupted = true;
    try {
      if (IS_POSIX) {
        process.kill(-child.pid, 'SIGINT');
      } else {
        child.kill('SIGINT');
      }
    } catch {
      try {
        child.kill('SIGINT');
      } catch {
        // Already gone: nothing to interrupt.
      }
    }
    return { ok: true };
  }

  /** End a session, killing whatever it is running. */
  stop(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    this.killChild(session, 'SIGKILL');
    this.sessions.delete(sessionId);
    return true;
  }

  /** End every session (application shutdown). */
  stopAll(): void {
    for (const id of Array.from(this.sessions.keys())) {
      this.stop(id);
    }
  }

  // -------------------------------------------------------------------------
  // Built-ins
  // -------------------------------------------------------------------------

  /**
   * Handle the three commands a stateless-per-command runner must own itself.
   *
   * Returns true when the line was consumed, so the caller does not spawn a
   * process for it.
   */
  private runBuiltin(session: SessionState, line: string): boolean {
    // A line with shell syntax is NOT one of these built-ins: `cd /tmp && pwd`
    // has to reach the shell, or the `&& pwd` tail would be read as part of the
    // directory name. See hasShellOperator().
    if (hasShellOperator(line)) {
      return false;
    }

    // `cd`, `cd <dir>`, `cd -`
    const cdMatch = /^cd(?:\s+(.*))?$/.exec(line);
    if (cdMatch) {
      this.builtinCd(session, cdMatch[1] || '');
      return true;
    }

    // `export NAME=value ...`
    const exportMatch = /^export\s+(.*)$/.exec(line);
    if (exportMatch) {
      this.builtinExport(session, exportMatch[1]);
      return true;
    }

    // `clear`
    if (line === 'clear') {
      this.sink({ sessionId: session.id, type: 'clear' });
      return true;
    }

    return false;
  }

  /** Change the session's working directory and tell the renderer about it. */
  private builtinCd(session: SessionState, argument: string): void {
    const raw = stripQuotes(argument);

    let target: string;
    if (raw === '') {
      target = os.homedir();
    } else if (raw === '-') {
      target = session.previousCwd || session.cwd;
    } else {
      target = path.resolve(session.cwd, expandHome(raw));
    }

    if (!isDirectory(target)) {
      this.sink({
        sessionId: session.id,
        type: 'data',
        data: 'cd: no such directory: ' + target + '\n'
      });
      return;
    }

    session.previousCwd = session.cwd;
    session.cwd = target;
    this.sink({ sessionId: session.id, type: 'cwd', cwd: target });
  }

  /** Set one or more environment variables for every later command. */
  private builtinExport(session: SessionState, assignmentText: string): void {
    const assignments = assignmentText.trim().split(/\s+/);
    let applied = false;

    for (const assignment of assignments) {
      const eq = assignment.indexOf('=');
      if (eq <= 0) {
        // A bare name would only make sense for a shell built-in lookup, which
        // has no meaning here; ignore it instead of guessing.
        continue;
      }
      const name = assignment.slice(0, eq).trim();
      const value = assignment.slice(eq + 1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        continue;
      }
      session.env[name] = value;
      applied = true;
    }

    if (!applied) {
      this.sink({
        sessionId: session.id,
        type: 'data',
        data: 'export: expected NAME=value\n'
      });
    }
  }

  // -------------------------------------------------------------------------
  // Process handling
  // -------------------------------------------------------------------------

  /** Spawn one command through the shell and stream its output. */
  private spawnCommand(session: SessionState, line: string): CmdRunResult {
    const shell = resolveShell();
    let child: ChildProcess;

    try {
      // shellFlags() runs the command through the shell's rc file when one
      // exists (see the SHELL_RC_FILES notes above), so aliases, PATH edits and
      // exported variables from ~/.bashrc reach the build exactly as they do in
      // the user's own terminal.
      child = spawn(shell, shellFlags(shell, line), {
        cwd: session.cwd,
        env: session.env,
        // Detached on POSIX puts the command in its OWN process group, which is
        // what lets interrupt() signal the whole tree with -pid.
        detached: IS_POSIX,
        stdio: ['pipe', 'pipe', 'pipe']
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }

    session.child = child;
    session.interrupted = false;
    session.streamed = 0;

    const sessionId = session.id;
    const emit = (event: CmdDataEvent): void => {
      this.sink(event);
    };

    const stream = (chunk: string): void => {
      if (session.streamed > MAX_OUTPUT_BYTES) {
        return;
      }
      session.streamed += Buffer.byteLength(chunk, 'utf8');
      if (session.streamed > MAX_OUTPUT_BYTES) {
        emit({
          sessionId,
          type: 'data',
          data: '\n[output truncated]\n'
        });
        return;
      }
      emit({ sessionId, type: 'data', data: chunk });
    };

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => stream(String(chunk)));
    }
    // STDERR GOES THROUGH A LINE FILTER, because an interactive shell without a
    // terminal complains about it before running anything (see
    // STARTUP_NOISE_PATTERNS above). Chunks are buffered until a newline so a
    // complaint split across two reads is still recognised, and whatever is
    // left in the buffer is flushed when the command exits.
    let stderrPending = '';
    const emitStderrLine = (line: string): void => {
      if (isStartupNoise(line)) {
        return;
      }
      stream(line + '\n');
    };
    const flushStderr = (): void => {
      if (stderrPending === '') {
        return;
      }
      const rest = stderrPending;
      stderrPending = '';
      if (!isStartupNoise(rest)) {
        stream(rest);
      }
    };

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrPending += String(chunk);
        let cut = stderrPending.indexOf('\n');
        while (cut !== -1) {
          const line = stderrPending.slice(0, cut);
          stderrPending = stderrPending.slice(cut + 1);
          emitStderrLine(line);
          cut = stderrPending.indexOf('\n');
        }
      });
    }

    child.on('error', (error: Error) => {
      if (session.child === child) {
        session.child = null;
      }
      emit({ sessionId, type: 'error', message: error.message });
      emit({ sessionId, type: 'exit', code: 127 });
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (session.child === child) {
        session.child = null;
      }
      let status: number;
      if (typeof code === 'number') {
        status = code;
      } else if (session.interrupted || signal === 'SIGINT') {
        // The conventional shell exit status for an interrupt.
        status = 130;
      } else {
        status = 0;
      }
      // Flush whatever the stderr line filter is still holding BEFORE the exit
      // event: the exit is what makes the pane paint the next prompt, so any
      // output arriving after it would be printed below the prompt. This also
      // covers a startup complaint that never ended in a newline.
      flushStderr();
      emit({ sessionId, type: 'exit', code: status });
    });

    return { ok: true };
  }

  /** Kill a session's running child (and its process group) without emitting. */
  private killChild(session: SessionState, signal: NodeJS.Signals): void {
    const child = session.child;
    if (!child || typeof child.pid !== 'number') {
      return;
    }
    session.child = null;
    try {
      if (IS_POSIX) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
    }
  }
}
