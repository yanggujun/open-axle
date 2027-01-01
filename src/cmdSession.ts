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

import type { ChildProcess } from 'child_process';
import { platformShellFlags, platformSpawn, platformSpawnOptions } from './cmdPlatform';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import type { CmdCompleteResult, CmdDataEvent, CmdRunResult, CmdStartResult } from './common/cmd';
import { buildSshCacheKey, buildSshConnectConfig, getSshConn, sshExec } from './core/remote';
import type { SshTarget } from './core/remote';

/** Where the manager pushes session events (main.ts wires this to IPC). */
export type CmdEventSink = (event: CmdDataEvent) => void;

/**
 * How to turn an `ssh://<serverName>/<path>` working directory into a concrete
 * SSH target.
 *
 * main.ts owns this lookup because the credentials live in the AGENT's cached
 * skill configuration (`ssh`, falling back to `scp`), which only the main
 * process can read. Injection keeps this module free of any dependency on
 * src/core/agent.ts - the same trick the command pane uses for its working
 * directory provider.
 */
export type RemoteTargetResolver = (
  serverName: string,
  modelName?: string
) => { target?: SshTarget; key?: string; error?: string };

/** POSIX gets a detached process group + real signal delivery. */
const IS_POSIX = process.platform !== 'win32';

/**
 * Environment that makes a command COLORIZE its output even though stdout is a
 * PIPE.
 *
 * This runner deliberately uses pipes rather than a pty (see the header), so
 * every program that follows the usual `isatty(1)` rule switches colour OFF:
 * `git status` prints plain names, `ls` prints no colours at all and a build's
 * red errors arrive as unadorned text. xterm.js parses SGR codes perfectly well
 * - nothing in src/cmdPane.ts has to change - so the only thing missing is the
 * hint that a terminal is watching.
 *
 *   - FORCE_COLOR / CLICOLOR_FORCE are honoured by Node tooling (chalk, jest,
 *     eslint, npm, tsc) and by many BSD-style tools.
 *   - GIT_CONFIG_COUNT injects `color.ui=always` into git WITHOUT touching the
 *     user's own git config, which is what makes `git status`, `git diff` and
 *     `git log` colourise here. This requires git >= 2.31; older git simply
 *     ignores the three variables.
 *   - TERM / COLORTERM advertise the palette xterm.js is configured for, so a
 *     program that picks 256-colour or truecolor output picks the right one.
 *
 * NOTE: GNU `ls` has no environment override - it colours only with
 * `--color=always` - so a distro alias of `ls --color=auto` still prints plain
 * text in this pane.
 */
function colorEnv(): NodeJS.ProcessEnv {
  return {
    TERM: 'xterm-256color',
    COLORTERM: 'truecolor',
    // 3 = truecolor, matching the COLORTERM advertised above.
    FORCE_COLOR: '3',
    CLICOLOR: '1',
    CLICOLOR_FORCE: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'color.ui',
    GIT_CONFIG_VALUE_0: 'always'
  };
}

/** How much output a single command may stream before being cut off. */
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

/**
 * The remote half of a session: where it runs and the channel it owns.
 *
 * Present only when the working directory was an `ssh://` URL. The ssh2 client
 * itself is CACHED and owned by src/core/remote.ts (never end()/destroy() here);
 * what this object owns is the ONE channel of the command currently running.
 */
interface RemoteSession {
  /** Resolved SSH target (host/port/user/auth) from the skill configuration. */
  target: SshTarget;
  /** Cache key of that target, so the cached client can be re-fetched. */
  key: string;
  /** Absolute POSIX path on the host that commands run in. */
  remotePath: string;
  /** Name of the server exactly as it appeared in the ssh:// URL. */
  serverName: string;
  /** The ssh2 Client (owned by the cache in src/core/remote.ts). */
  client: any;
  /** Channel of the command currently running, or null while the prompt is free. */
  stream: any;
  /**
   * Variables the user exported in THIS session, re-applied to every remote
   * command line.
   *
   * Only the ones typed at the prompt are kept: the local process environment
   * must NOT be forwarded to the host, because it describes the client machine
   * (PATH, WINDIR, TEMP, ...) and would corrupt the remote shell's own setup.
   * Each command is its own ssh channel, so the exports have to be replayed on
   * every one of them - exactly how the local built-ins persist across commands.
   */
  env: Record<string, string>;
}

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
  /** Remote session state; absent (null) when the session runs locally. */
  remote: RemoteSession | null;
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

/** A parsed `ssh://<serverName>/<path>` URL. */
interface ParsedSshUrl {
  serverName: string;
  path: string;
}

/**
 * Parse `ssh://<serverName>/<path>` the same way the main process does.
 *
 * `ssh://server//a//b/` yields { serverName: 'server', path: '/a/b' }: the
 * leading slashes of the path are kept as one and any repeats collapsed, so
 * the value is usable as an absolute POSIX path on the host.
 */
function parseSshUrl(raw: string): ParsedSshUrl | null {
  const trimmed = (raw || '').trim();
  if (trimmed.toLowerCase().indexOf('ssh://') !== 0) {
    return null;
  }
  const withoutScheme = trimmed.slice('ssh://'.length);
  const slash = withoutScheme.indexOf('/');
  const serverName = slash === -1 ? withoutScheme : withoutScheme.slice(0, slash);
  if (!serverName) {
    return null;
  }
  const rest = slash === -1 ? '/' : withoutScheme.slice(slash);
  return { serverName, path: normalizeRemotePath(rest) };
}

/** Collapse repeated slashes and drop a trailing one (POSIX remote paths). */
function normalizeRemotePath(p: string): string {
  let s = (p || '/').replace(/\\/g, '/');
  s = s.replace(/\/{2,}/g, '/');
  if (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  if (!s.startsWith('/')) {
    s = '/' + s;
  }
  return s;
}

/** The ssh:// display form kept in session.cwd for a remote session. */
function remoteDisplayPath(serverName: string, remotePath: string): string {
  return 'ssh://' + serverName + normalizeRemotePath(remotePath);
}

/** Shell-quote one word for the remote POSIX shell. */
function shellQuote(word: string): string {
  return "'" + word.replace(/'/g, "'\\''") + "'";
}

// ---------------------------------------------------------------------------
// Remote shell helpers
// ---------------------------------------------------------------------------

/**
 * A shell expression for a path TYPED BY THE USER on a remote host.
 *
 * A leading `~` has to be expanded ON THE HOST: os.homedir() describes THIS
 * machine, and the remote account's home directory cannot be known here. The
 * expression therefore leans on the host's own `$HOME` (the same trick the
 * remote completion listing uses), and everything else is single quoted so a
 * path with spaces or quotes stays one word.
 *
 * Both `''` and `'~'` mean "the remote home directory".
 */
function remotePathExpr(raw: string): string {
  if (raw === '' || raw === '~') {
    return '"$HOME"';
  }
  if (raw.startsWith('~/')) {
    return '"$HOME"/' + shellQuote(raw.slice(2));
  }
  return shellQuote(raw);
}

/**
 * Wrap a remote script so the host's shell reads its RC FILE first.
 *
 * `client.exec()` hands the command to the user's LOGIN shell run
 * NON-INTERACTIVELY, so ~/.bashrc is skipped: every distribution's bashrc opens
 * with the standard `case $- in *i*) ;; *) return;; esac` guard, and that is
 * what keeps an alias, a PATH edit or an exported variable in it invisible to a
 * remote command. Re-entering bash as an INTERACTIVE shell reads the rc file
 * before the script runs - exactly what shellFlags() does for a LOCAL session.
 *
 * `-i` and NOT `-l`: a LOGIN shell reads ~/.bash_profile instead of ~/.bashrc,
 * so `-l -i` would lose the very file this is meant to load.
 *
 * `bash` is checked for first, so a host without it keeps its own login shell
 * and runs the plain script. The `if` propagates the taken branch's exit
 * status, so the command's own status is still what the channel reports.
 */
function wrapRemoteInteractive(script: string): string {
  return (
    'if command -v bash >/dev/null 2>&1; then bash -i -c ' +
    shellQuote(script) +
    '; else ' +
    script +
    '; fi'
  );
}

/**
 * Line filter for a shell's stderr, dropping the complaints an INTERACTIVE
 * shell makes when it has no terminal (see STARTUP_NOISE_PATTERNS).
 *
 * BOTH halves of the runner start an interactive shell: the local one spawns
 * `bash -i -c` directly, the remote one re-enters the host's shell the same way
 * (see wrapRemoteInteractive). The noise therefore arrives on both stderr
 * streams and is dropped in one place. Chunks are buffered until a newline so a
 * complaint split across two reads is still recognised, and whatever is left in
 * the buffer is flushed when the stream ends.
 */
function createStderrFilter(emit: (text: string) => void): {
  push(chunk: string): void;
  flush(): void;
} {
  let pending = '';
  const emitLine = (line: string): void => {
    if (isStartupNoise(line)) {
      return;
    }
    emit(line + '\n');
  };
  return {
    push(chunk: string): void {
      pending += chunk;
      let cut = pending.indexOf('\n');
      while (cut !== -1) {
        const line = pending.slice(0, cut);
        pending = pending.slice(cut + 1);
        emitLine(line);
        cut = pending.indexOf('\n');
      }
    },
    flush(): void {
      if (pending === '') {
        return;
      }
      const rest = pending;
      pending = '';
      if (!isStartupNoise(rest)) {
        emit(rest);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Tab completion
//
// Every command is spawned as `shell -c <line>`, so there is NO persistent
// shell whose own readline could complete for us: the candidates have to be
// gathered HERE, in the process that owns fs and the SSH channel.
// ---------------------------------------------------------------------------

/** One directory entry the completer can offer. */
interface CompletionEntry {
  name: string;
  dir: boolean;
}

/** The built-ins this runner owns itself (see runBuiltin); always completable. */
const COMPLETION_BUILTINS = ['cd', 'export', 'clear'];

/** How long a PATH scan is reused before it is re-read. */
const COMMAND_CACHE_MS = 15000;

let commandCache: { at: number; names: string[] } | null = null;

/** Remote command names, per cached ssh connection key (see listRemoteCommands). */
const remoteCommandCache = new Map<string, { at: number; names: string[] }>();

/**
 * Most candidates one request may answer with.
 *
 * An empty prefix in /usr/bin would otherwise ship tens of thousands of names to
 * the renderer on a single keystroke.
 */
const MAX_COMPLETIONS = 2000;

/**
 * Split a word at its last '/': `src/co` -> { dirPart: 'src/', base: 'co' }.
 *
 * The directory part KEEPS its trailing slash so a candidate can be rebuilt as
 * `dirPart + name` without re-deriving where the directory ended. A word with
 * no slash at all has an empty dirPart (it is relative to the session's cwd).
 */
function splitCompletionWord(word: string): { dirPart: string; base: string } {
  const idx = word.lastIndexOf('/');
  if (idx === -1) {
    return { dirPart: '', base: word };
  }
  return { dirPart: word.slice(0, idx + 1), base: word.slice(idx + 1) };
}

/**
 * True when a COMMAND name is expected at this point in the line: at the very
 * start, or right after a command separator (`|`, `&&`, `;`, `(`).
 *
 * `before` is the text preceding the word being completed.
 */
function isCommandPosition(before: string): boolean {
  const trimmed = before.replace(/\s+$/, '');
  if (trimmed === '') {
    return true;
  }
  return /[|&;(]$/.test(trimmed);
}

/** Windows and macOS complete case-insensitively, like their own shells do. */
const COMPLETION_CASE_INSENSITIVE =
  process.platform === 'win32' || process.platform === 'darwin';

/**
 * True when `name` completes `base`.
 *
 * Dotfiles are only offered when the typed base itself starts with '.' - the
 * same rule bash applies, so a bare prefix never dumps a hidden-file wall.
 */
function matchesCompletionBase(name: string, base: string): boolean {
  if (!base.startsWith('.') && name.startsWith('.')) {
    return false;
  }
  if (!COMPLETION_CASE_INSENSITIVE) {
    return name.startsWith(base);
  }
  return name.toLowerCase().startsWith(base.toLowerCase());
}

/** Directory entries of a LOCAL directory (symlinks resolved); [] on error. */
function readLocalEntries(dir: string): CompletionEntry[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
      if (entry.isDirectory()) {
        return { name: entry.name, dir: true };
      }
      if (entry.isSymbolicLink()) {
        // A symlink to a directory completes like the directory it points at.
        let isDir = false;
        try {
          isDir = fs.statSync(path.join(dir, entry.name)).isDirectory();
        } catch {
          isDir = false;
        }
        return { name: entry.name, dir: isDir };
      }
      return { name: entry.name, dir: false };
    });
  } catch {
    return [];
  }
}

/** Strip a Windows executable suffix so completion offers the bare name. */
function stripCommandExtension(name: string): string {
  if (process.platform !== 'win32') {
    return name;
  }
  return name.replace(/\.(exe|com|bat|cmd|ps1)$/i, '');
}

/**
 * Every command name reachable on PATH, plus this runner's own built-ins.
 *
 * Cached for COMMAND_CACHE_MS because a scan touches every PATH directory and
 * Tab is pressed repeatedly on the same line.
 */
function listCommandNames(env: NodeJS.ProcessEnv): string[] {
  if (commandCache && Date.now() - commandCache.at < COMMAND_CACHE_MS) {
    return commandCache.names;
  }

  const found = new Set<string>(COMPLETION_BUILTINS);
  const pathVar = env.PATH || env.Path || process.env.PATH || '';
  for (const dir of pathVar.split(path.delimiter).filter(Boolean)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        continue;
      }
      if (process.platform !== 'win32') {
        // Only executables are commands; a README inside a PATH directory is
        // not something the shell could run.
        try {
          fs.accessSync(path.join(dir, entry.name), fs.constants.X_OK);
        } catch {
          continue;
        }
      }
      found.add(stripCommandExtension(entry.name));
    }
  }

  const names = Array.from(found).sort();
  commandCache = { at: Date.now(), names };
  return names;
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
  /**
   * Turns an ssh://<server>/<path> working directory into an SSH target.
   *
   * Optional so a caller that only ever runs local commands keeps the old
   * behaviour; when absent an ssh:// directory is refused with a clear message
   * instead of silently running the build in the wrong tree.
   */
  private readonly resolveRemote: RemoteTargetResolver | null;

  constructor(sink: CmdEventSink, resolveRemote?: RemoteTargetResolver) {
    this.sink = sink;
    this.resolveRemote = resolveRemote || null;
  }

  /**
   * Open a session rooted at `requestedCwd` (the active model's working dir).
   *
   * Only LOCAL directories are supported: an ssh:// working directory has no
   * local process to start, so it is refused with a clear message instead of
   * silently running the build in the wrong place.
   */
  async start(requestedCwd?: string, modelName?: string): Promise<CmdStartResult> {
    const raw = (requestedCwd || '').trim();
    if (raw.toLowerCase().startsWith('ssh://')) {
      // A remote working directory runs the command line ON THE SERVER over
      // the same cached SSH connection the Files tab browses with. Failure to
      // resolve/connect is reported as a plain error the pane prints, so the
      // user sees why there is no remote prompt.
      return this.startRemote(raw, modelName);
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
      // colorEnv() forces COLOUR output through the pipe (see its doc comment)
      // and carries the TERM/COLORTERM this pane's xterm.js is drawn for.
      env: {
        ...process.env,
        ...colorEnv()
      },
      child: null,
      interrupted: false,
      streamed: 0,
      remote: null
    };
    this.sessions.set(id, session);

    // The shell string tells the pane whether the user's rc file is in effect
    // ('bash (rc loaded)' vs a plain 'bash'), which is the one thing that
    // cannot be seen from the prompt itself.
    return { ok: true, sessionId: id, cwd, shell: describeShell(resolveShell()) };
  }

  /**
   * Open a session whose commands run ON A REMOTE HOST over SSH.
   *
   * The URL form is `ssh://<serverName>/<absolute pom path>`, the exact shape
   * the Files tab and the working-directory picker already produce. The server
   * name is looked up in the agent's skill configuration by the injected
   * resolver (src/main.ts), so nothing about credentials lives in this module.
   *
   * The SSH client is taken from the shared cache in src/core/remote.ts and is
   * NOT owned by this session: it is reused across commands and survives until
   * the transport dies. What the session owns is the single shell channel of
   * the command currently running.
   */
  private async startRemote(raw: string, modelName?: string): Promise<CmdStartResult> {
    if (!this.resolveRemote) {
      return { ok: false, error: 'Remote command lines are not available.' };
    }

    const parsed = parseSshUrl(raw);
    if (!parsed) {
      return { ok: false, error: 'Not a valid remote working directory: ' + raw };
    }

    let resolved: { target?: SshTarget; key?: string; error?: string };
    try {
      resolved = this.resolveRemote(parsed.serverName, modelName);
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }

    if (!resolved || resolved.error || !resolved.target || !resolved.key) {
      return { ok: false, error: (resolved && resolved.error) || 'Unknown remote server: ' + parsed.serverName };
    }

    let client: any;
    try {
      client = await getSshConn(resolved.key, buildSshConnectConfig(resolved.target));
    } catch (error) {
      return {
        ok: false,
        error: 'Failed to connect to ' + parsed.serverName + ': ' + (error instanceof Error ? error.message : String(error))
      };
    }

    const remotePath = normalizeRemotePath(parsed.path);
    const id = crypto.randomUUID();
    const session: SessionState = {
      id,
      // cwd/previousCwd keep the ssh:// form so the pane can show WHERE the
      // session lives; `cd` on a remote session rewrites them via the remote
      // path (see builtinCd).
      cwd: remoteDisplayPath(parsed.serverName, remotePath),
      previousCwd: remoteDisplayPath(parsed.serverName, remotePath),
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor'
      },
      child: null,
      interrupted: false,
      streamed: 0,
      remote: {
        target: resolved.target,
        key: resolved.key,
        remotePath,
        serverName: parsed.serverName,
        client,
        stream: null,
        env: {}
      }
    };
    this.sessions.set(id, session);

    return {
      ok: true,
      sessionId: id,
      cwd: session.cwd,
      shell: 'bash (remote: ' + parsed.serverName + ')'
    };
  }

  /**
   * Submit one input line to a session.
   *
   * With `appendInput` the text is written to the STDIN of the command that is
   * already running (a prompt the command is waiting on) instead of starting a
   * new one; that is the extent of the interactivity pipes allow, and it is
   * enough for the occasional `Are you sure? [y/N]`.
   */
  async run(sessionId: string, line: string, appendInput = false): Promise<CmdRunResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, error: 'Command session not found.' };
    }

    // Raw stdin for a command that is WAITING on input. The text arrives as
    // keystrokes and is forwarded verbatim, so an empty line - the user pressing
    // Enter at a `[y/N]` prompt - has to become a bare newline instead of being
    // stripped away by the trailing-newline cleanup the command path needs.
    if (appendInput) {
      const raw = line || '';
      const payload = raw === '' ? '\n' : raw.replace(/\r\n/g, '\n');

      // Remote session: the running command is the ssh2 shell channel.
      if (session.remote) {
        const stream = session.remote.stream;
        if (!stream || (typeof stream.destroyed === 'boolean' && stream.destroyed)) {
          return { ok: false, error: 'No running command is waiting for input.' };
        }
        try {
          stream.write(payload);
        } catch {
          return { ok: false, error: 'The remote command is no longer accepting input.' };
        }
        return { ok: true };
      }

      if (!session.child || !session.child.stdin || session.child.stdin.destroyed) {
        return { ok: false, error: 'No running command is waiting for input.' };
      }
      session.child.stdin.write(payload);
      return { ok: true };
    }

    const text = (line || '').replace(/\r\n/g, '\n').replace(/\n+$/, '');

    const running = session.remote
      ? !!session.remote.stream
      : !!session.child;
    if (running) {
      return {
        ok: false,
        error: 'A command is still running. Press Ctrl+C to interrupt it.'
      };
    }

    const trimmed = text.trim();
    if (trimmed === '') {
      return { ok: true };
    }

    // A REMOTE session handles `cd` itself: the directory has to be resolved ON
    // THE HOST over the wire (and an ssh:// URL cannot be stat'ed locally), so
    // it is an async step that happens before anything is spawned. `export` and
    // `clear` stay in runBuiltin(), which needs no round trip.
    if (session.remote && !hasShellOperator(trimmed)) {
      const remoteCd = /^cd(?:\s+(.*))?$/.exec(trimmed);
      if (remoteCd) {
        await this.builtinCdRemote(session, remoteCd[1] || '');
        this.sink({ sessionId: session.id, type: 'exit', code: 0 });
        return { ok: true };
      }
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

    // REMOTE session: there is no local pid. Destroying the shell channel makes
    // the ssh server send SIGHUP to the remote command, which is what stops a
    // build started over the wire.
    if (session.remote) {
      const stream = session.remote.stream;
      session.interrupted = true;
      if (stream) {
        try {
          if (typeof stream.signal === 'function') {
            stream.signal('INT');
          }
          stream.close();
        } catch {
          try {
            stream.destroy();
          } catch {
            // Already gone.
          }
        }
      }
      return { ok: true };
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

  /**
   * Tab-complete the word at the cursor.
   *
   * The renderer sends the WHOLE line plus the caret position, because only the
   * main process can see PATH (fs) or the remote host (SSH). The answer names
   * the exact range to replace, so the caller does not re-derive where the word
   * began.
   *
   * Which kind of candidate is offered follows the shell's own rule: a word in
   * COMMAND position (start of line, or after a separator) with no slash is
   * completed from PATH; everything else from the filesystem.
   */
  async complete(sessionId: string, line: string, cursor?: number): Promise<CmdCompleteResult> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return { ok: false, start: 0, end: 0, candidates: [], error: 'Command session not found.' };
    }

    const text = line || '';
    const pos = Math.max(0, Math.min(typeof cursor === 'number' ? cursor : text.length, text.length));

    // The word being completed runs from the last whitespace before the caret.
    let wordStart = pos;
    while (wordStart > 0 && !/\s/.test(text.charAt(wordStart - 1))) {
      wordStart -= 1;
    }
    const word = text.slice(wordStart, pos);
    const beforeWord = text.slice(0, wordStart);
    const { dirPart, base } = splitCompletionWord(word);

    // A word with a slash is always a path, even in command position: the user
    // is typing `./build.sh`, not looking for a command to spell that way.
    const wantsCommand = dirPart === '' && isCommandPosition(beforeWord);

    let candidates: string[];

    if (wantsCommand) {
      const names = session.remote
        ? await this.listRemoteCommands(session.remote)
        : listCommandNames(session.env);
      candidates = names.filter((name) => matchesCompletionBase(name, base));
    } else {
      const entries = session.remote
        ? await this.listRemoteEntries(session.remote, dirPart)
        : readLocalEntries(
            dirPart === '' ? session.cwd : path.resolve(session.cwd, expandHome(dirPart))
          );

      candidates = entries
        .filter((entry) => matchesCompletionBase(entry.name, base))
        .map((entry) => dirPart + entry.name + (entry.dir ? '/' : ''));

      // '.' and '..' are real directories but never appear in readdir output,
      // so they are added by hand when the user is actually asking for dotfiles.
      if (base.startsWith('.')) {
        for (const pseudo of ['.', '..']) {
          if (pseudo.startsWith(base)) {
            candidates.push(dirPart + pseudo + '/');
          }
        }
      }
    }

    candidates.sort();
    if (candidates.length > MAX_COMPLETIONS) {
      candidates = candidates.slice(0, MAX_COMPLETIONS);
    }

    return { ok: true, start: wordStart, end: pos, candidates };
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

    // `cd`, `cd <dir>`, `cd -`. A REMOTE session never reaches this branch: its
    // cd needs an SSH round trip and is handled (awaited) by run() itself, which
    // is why this one must be local-only - resolving an ssh:// cwd with
    // fs.statSync would always report 'no such directory'.
    const cdMatch = /^cd(?:\s+(.*))?$/.exec(line);
    if (cdMatch) {
      if (session.remote) {
        return true;
      }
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
      // A REMOTE session must NOT put anything into session.env: that object
      // starts as a copy of the local process environment, and forwarding a
      // PATH/WINDIR/TEMP from the client machine to the remote shell would
      // break it. Only what the user typed is kept, and it is replayed on every
      // remote command line (see spawnRemote).
      if (session.remote) {
        session.remote.env[name] = value;
      } else {
        session.env[name] = value;
      }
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
    // A REMOTE session runs the line ON THE HOST over SSH instead of spawning a
    // local process. The check comes first so no local shell is ever started
    // for an ssh:// working directory.
    if (session.remote) {
      return this.spawnRemote(session, line);
    }

    const shell = resolveShell();
    let child: ChildProcess;

    try {
      // shellFlags() runs the command through the shell's rc file when one
      // exists (see the SHELL_RC_FILES notes above), so aliases, PATH edits and
      // exported variables from ~/.bashrc reach the build exactly as they do in
      // the user's own terminal.
      // cmd.exe has no '-c' switch: platformShellFlags() supplies '/d /s /c'
      // on Windows and returns null on POSIX, where shellFlags() is used
      // unchanged. platformSpawnOptions() is an empty object off Windows, so
      // the spread below adds nothing there.
      const args = platformShellFlags(shell, line) || shellFlags(shell, line);
      child = platformSpawn(shell, args, {
        cwd: session.cwd,
        env: session.env,
        // Detached on POSIX puts the command in its OWN process group, which is
        // what lets interrupt() signal the whole tree with -pid.
        detached: IS_POSIX,
        stdio: ['pipe', 'pipe', 'pipe'],
        ...platformSpawnOptions()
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
    // STDERR GOES THROUGH THE LINE FILTER, because an interactive shell without a
    // terminal complains about it before running anything (see
    // STARTUP_NOISE_PATTERNS above). createStderrFilter buffers chunks until a
    // newline so a complaint split across two reads is still recognised, and
    // holds whatever is left until flush() is called when the command exits.
    const stderrFilter = createStderrFilter((text: string) => stream(text));

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderrFilter.push(String(chunk));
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
      stderrFilter.flush();
      emit({ sessionId, type: 'exit', code: status });
    });

    return { ok: true };
  }

  /**
   * Run one line ON THE REMOTE HOST over an ssh2 channel.
   *
   * `client.exec()` runs the line through the host's own login shell - bash on
   * any normal Linux box - so pipes, globs, `&&`, `${VAR}` expansion, aliases
   * from the host's rc files and the command's exit status all behave exactly
   * as they would in an interactive ssh session. A channel is also still
   * WRITABLE, which is what keeps the `[y/N]` answer path (appendInput) working
   * for a remote command.
   *
   * Each command gets its OWN channel, so the working directory and the exported
   * variables are replayed on every one of them (see RemoteSession.env): that is
   * the remote equivalent of the local built-ins persisting across commands.
   */
  private spawnRemote(session: SessionState, line: string): CmdRunResult {
    const remote = session.remote;
    if (!remote) {
      return { ok: false, error: 'No remote session.' };
    }
    if (remote.stream) {
      return { ok: false, error: 'A command is still running. Press Ctrl+C to interrupt it.' };
    }

    const sessionId = session.id;
    const emit = (event: CmdDataEvent): void => {
      this.sink(event);
    };

    const streamChunk = (chunk: string): void => {
      if (session.streamed > MAX_OUTPUT_BYTES) {
        return;
      }
      session.streamed += Buffer.byteLength(chunk, 'utf8');
      if (session.streamed > MAX_OUTPUT_BYTES) {
        emit({ sessionId, type: 'data', data: '\n[output truncated]\n' });
        return;
      }
      emit({ sessionId, type: 'data', data: chunk });
    };

    // Enter the directory, replay this session's exports, then the line itself.
    // Every value is single-quoted so a path with spaces (or a variable whose
    // value contains a quote) cannot break out of the command.
    //
    // colorEnv() goes UNDERNEATH the session's own exports: the remote shell
    // does not inherit this machine's environment (forwarding PATH/WINDIR here
    // would corrupt the host), so the colour hints have to be sent explicitly -
    // but an `export FORCE_COLOR=0` typed at the prompt must still override
    // them, exactly as the local half lets it.
    const remoteVars: Record<string, string> = { ...colorEnv(), ...remote.env } as Record<string, string>;
    const exports = Object.keys(remoteVars)
      .map((name) => 'export ' + name + '=' + shellQuote(remoteVars[name]))
      .join('; ');
    let script = 'cd ' + shellQuote(remote.remotePath);
    if (exports) {
      script += ' && ' + exports;
    }
    script += ' && ' + line;

    // `exec()` hands the script to the host's LOGIN shell run
    // non-interactively, which skips ~/.bashrc (its `case $- in *i*)` guard
    // returns for a non-interactive shell). Re-entering bash as an INTERACTIVE
    // shell reads the rc file first, so aliases, PATH edits and exported
    // variables from it reach the command - exactly what the local half does
    // with shellFlags().
    const remoteCommand = wrapRemoteInteractive(script);

    session.interrupted = false;
    session.streamed = 0;

    try {
      remote.client.exec(remoteCommand, (err: Error | undefined, stream: any) => {
        if (err) {
          emit({ sessionId, type: 'error', message: err.message });
          emit({ sessionId, type: 'exit', code: 127 });
          return;
        }

        remote.stream = stream;

        // The remote script runs through an INTERACTIVE shell (see
        // wrapRemoteInteractive), so its stderr can carry the same 'no job
        // control in this shell' complaint the local path filters out. It goes
        // through the same line filter, and the filter is flushed before the
        // exit event for the same reason: anything surfaced after the exit would
        // be printed below the next prompt.
        const stderrFilter = createStderrFilter((text: string) => streamChunk(text));

        stream.on('data', (chunk: Buffer) => {
          streamChunk(chunk.toString('utf8'));
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          stderrFilter.push(chunk.toString('utf8'));
        });
        stream.on('close', (code: number | null) => {
          remote.stream = null;
          let status: number;
          if (typeof code === 'number') {
            status = code;
          } else if (session.interrupted) {
            status = 130;
          } else {
            status = 0;
          }
          stderrFilter.flush();
          emit({ sessionId, type: 'exit', code: status });
        });
        stream.on('error', (streamErr: Error) => {
          remote.stream = null;
          emit({ sessionId, type: 'error', message: streamErr.message });
          emit({ sessionId, type: 'exit', code: 1 });
        });
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }

    return { ok: true };
  }

  /**
   * `cd` for a REMOTE session: the directory has to be resolved ON THE HOST.
   *
   * The local built-in would run fs.statSync on an ssh:// path and always
   * report 'no such directory', which is why this exists separately. The host's
   * own shell resolves the argument (relative to the current remote directory,
   * `~` for the home directory), and the resulting absolute path from `pwd`
   * becomes the new directory for every later command.
   */
  private async builtinCdRemote(session: SessionState, argument: string): Promise<void> {
    const remote = session.remote;
    if (!remote) {
      return;
    }

    const raw = stripQuotes(argument);
    let target: string;
    if (raw === '') {
      // `cd` with no argument goes to the remote home directory. The EMPTY
      // string is what remotePathExpr() turns into the HOST's own $HOME.
      target = '';
    } else if (raw === '-') {
      const previous = parseSshUrl(session.previousCwd);
      target = previous ? previous.path : remote.remotePath;
    } else {
      target = raw;
    }

    // The argument goes through remotePathExpr(), NOT shellQuote(). A quoted `~`
    // is a LITERAL '~' to the remote shell, so `cd`, `cd ~` and `cd ~/sub` all
    // looked for a directory of that literal name and reported 'no such
    // directory' - the remote cd never worked at all. remotePathExpr expands a
    // leading ~ against the HOST's $HOME (this machine's os.homedir() describes
    // the wrong account) and single-quotes everything else.
    // Each exec channel is a FRESH shell rooted in the login HOME directory,
    // so a RELATIVE argument (`cd sub`, `cd ..`) has to be applied AFTER
    // entering the session's own directory; otherwise it is resolved against
    // $HOME and reports 'no such directory'. listRemoteEntries() has always
    // primed its `cd` this way - this one did not, which is why only an
    // absolute remote `cd` ever worked.
    const command =
      'cd ' + shellQuote(remote.remotePath) + ' && cd -- ' + remotePathExpr(target) + ' && pwd';

    // Deliberately NOT wrapped in wrapRemoteInteractive(): `cd` and `pwd` are
    // shell built-ins that need no rc file, and an interactive shell would only
    // add its startup complaints to stderr.
    let stdout = '';
    let stderr = '';
    let exitCode: number | null = null;
    try {
      await new Promise<void>((resolve) => {
        remote.client.exec(command, (err: Error | undefined, stream: any) => {
          if (err) {
            stderr = err.message;
            resolve();
            return;
          }
          stream.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf8');
          });
          stream.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf8');
          });
          stream.on('close', (code: number | null) => {
            exitCode = typeof code === 'number' ? code : null;
            resolve();
          });
          stream.on('error', (streamErr: Error) => {
            stderr = streamErr.message;
            resolve();
          });
        });
      });
    } catch (error) {
      stderr = error instanceof Error ? error.message : String(error);
    }

    // SUCCESS IS THE CHANNEL'S EXIT STATUS plus an ABSOLUTE path from `pwd`.
    // A non-empty stderr is NOT a failure any more: the host's own profile
    // scripts may print anything at all, and `cd` writes its diagnostic to
    // stderr while the exit status is what actually says whether it worked. The
    // old test (`stderr !== ''`) therefore reported a failed cd on a host whose
    // login shell printed a single warning line.
    const resolved = stdout.trim().split(/\r?\n/).filter(Boolean).pop() || '';
    if (exitCode !== 0 || !resolved.startsWith('/')) {
      this.sink({
        sessionId: session.id,
        type: 'data',
        data: 'cd: ' + (stderr.trim() || 'no such directory: ' + (target || '~')) + '\n'
      });
      return;
    }

    const nextPath = normalizeRemotePath(resolved);
    session.previousCwd = session.cwd;
    remote.remotePath = nextPath;
    session.cwd = remoteDisplayPath(remote.serverName, nextPath);
    this.sink({ sessionId: session.id, type: 'cwd', cwd: session.cwd });
  }

  /** Kill a session's running child (and its process group) without emitting. */
  /**
   * Directory entries of a REMOTE directory, via the host's own `ls`.
   *
   * `-p` marks directories with a trailing '/', which is exactly the signal the
   * caller needs to keep completing instead of ending the word; `-A` keeps
   * dotfiles (the dotfile rule itself is applied in matchesCompletionBase).
   */
  private async listRemoteEntries(
    remote: RemoteSession,
    dirPart: string
  ): Promise<CompletionEntry[]> {
    let dirExpr: string;
    if (dirPart === '') {
      dirExpr = "'.'";
    } else if (dirPart === '~/') {
      dirExpr = '"$HOME/"';
    } else if (dirPart.startsWith('~/')) {
      dirExpr = '"$HOME"/' + shellQuote(dirPart.slice(2));
    } else {
      dirExpr = shellQuote(dirPart);
    }

    const command = 'cd ' + shellQuote(remote.remotePath) + ' && ls -1Ap -- ' + dirExpr;
    try {
      const out = await sshExec(remote.target, command);
      return out
        .split(/\r?\n/)
        .filter((entry) => entry.length > 0)
        .map((entry) =>
          entry.endsWith('/')
            ? { name: entry.slice(0, -1), dir: true }
            : { name: entry, dir: false }
        );
    } catch {
      // An unreadable directory simply has nothing to offer.
      return [];
    }
  }

  /**
   * Command names on the REMOTE host, cached per connection.
   *
   * The remote PATH is walked with the host's own `ls`, so completion matches
   * what the host can actually run - its PATH is not this machine's.
   */
  private async listRemoteCommands(remote: RemoteSession): Promise<string[]> {
    const cached = remoteCommandCache.get(remote.key);
    if (cached && Date.now() - cached.at < COMMAND_CACHE_MS) {
      return cached.names;
    }

    const command =
      'for d in $(echo "$PATH" | tr ":" " "); do ls -1A "$d" 2>/dev/null; done';
    try {
      const out = await sshExec(remote.target, command);
      const found = new Set<string>(COMPLETION_BUILTINS);
      for (const name of out.split(/\r?\n/)) {
        if (name) {
          found.add(name);
        }
      }
      const names = Array.from(found).sort();
      remoteCommandCache.set(remote.key, { at: Date.now(), names });
      return names;
    } catch {
      return COMPLETION_BUILTINS.slice();
    }
  }

  private killChild(session: SessionState, signal: NodeJS.Signals): void {
    // REMOTE session: there is no local pid to signal. Closing the channel is
    // what makes the host's sshd hang up the remote command.
    if (session.remote) {
      const stream = session.remote.stream;
      session.remote.stream = null;
      if (stream) {
        try {
          stream.close();
        } catch {
          try {
            stream.destroy();
          } catch {
            // Already gone.
          }
        }
      }
      return;
    }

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
