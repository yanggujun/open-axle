/**
 * cmd.ts - the TYPES shared by the embedded command line.
 *
 * Kept in a dependency-free module (no fs, no electron) because three places
 * import them and only one of them may pull Node modules in:
 *
 *   - src/cmdSession.ts  the MAIN-process runner (spawns the shell)
 *   - src/preload.ts     the contextBridge surface (types only)
 *   - src/cmdPane.ts     the RENDERER xterm.js frontend
 *
 * Importing these from cmdSession.ts instead would drag child_process into the
 * preload and renderer bundles.
 */

/** Result of opening a command session. */
export interface CmdStartResult {
  ok: boolean;
  /** Opaque id used by every other command call. */
  sessionId?: string;
  /** The directory the session starts in (always an absolute LOCAL path). */
  cwd?: string;
  /** Shell the session runs commands with, for the banner. */
  shell?: string;
  error?: string;
}

/** Result of submitting or cancelling a command. */
export interface CmdRunResult {
  ok: boolean;
  error?: string;
}

/**
 * Answer to a Tab completion request.
 *
 * `start`/`end` are indices into the line the caller sent (end exclusive): the
 * candidates are COMPLETE replacement words for that range, not suffixes, so a
 * prefix such as `src/co` can be replaced by `src/core/` in one step and the
 * caller never has to re-derive which part of the word was the directory.
 *
 * A candidate ending in '/' is a DIRECTORY: the caller keeps completing inside
 * it instead of appending a space.
 */
export interface CmdCompleteResult {
  ok: boolean;
  start: number;
  end: number;
  candidates: string[];
  error?: string;
}

/**
 * One event pushed from MAIN to the renderer for ONE session.
 *
 *   'data'   stdout/stderr bytes, already decoded as UTF-8
 *   'exit'   the command finished; `code` is its exit status
 *   'cwd'    the session's current directory changed (a `cd` built-in ran)
 *   'clear'  the pane should clear its screen (a `clear` built-in ran)
 *   'error'  something could not be started (no such session, spawn failed)
 */
export interface CmdDataEvent {
  sessionId: string;
  type: 'data' | 'exit' | 'cwd' | 'clear' | 'error';
  data?: string;
  code?: number;
  cwd?: string;
  message?: string;
}
