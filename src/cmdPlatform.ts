/**
 * cmdPlatform.ts - WINDOWS-ONLY shims for the embedded command line.
 *
 * WHY THIS IS ITS OWN FILE.
 *
 * src/cmdSession.ts was written against a POSIX shell: spawn(shell, ['-c', line]).
 * cmd.exe has NO '-c' switch (its switches are /c run-and-exit and /k keep-open),
 * so on Windows it started an INTERACTIVE session that ignored the line and never
 * exited - which is why the pane hung in its running phase (no output, white typed
 * text, a dead Backspace).
 *
 * Every Windows decision therefore lives here, and EVERY export returns the neutral
 * value on POSIX so the single hook in cmdSession.ts cannot change Linux behaviour:
 *
 *   - platformShellFlags()   -> null      (the caller keeps its own shellFlags())
 *   - platformSpawnOptions() -> {}        (the spread adds no key at all)
 *   - platformSpawn()        -> spawn()   (the child comes back untouched)
 */

import { execFile, spawn as nodeSpawn } from 'child_process';
import type { ChildProcess, SpawnOptions } from 'child_process';
import * as path from 'path';

/** Win32 detection, evaluated once: the platform never changes at runtime. */
const IS_WIN = process.platform === 'win32';

/**
 * Shell arguments that run ONE command line, or null on POSIX.
 *
 * Mirrors what child_process.exec() itself does on Windows:
 *
 *   /d  ignore the AutoRun commands a registry key injects into every cmd
 *       (HKCU\Software\Microsoft\Command Processor\AutoRun)
 *   /s  strip the OUTER pair of quotes and take the rest literally, which is
 *       what lets a line that contains its own quotes survive intact
 *   /c  run the command, then TERMINATE - without it cmd stays interactive,
 *       never runs the line and never exits, so no 'close' event is ever seen
 *
 * PowerShell gets its own non-interactive invocation for the same reason.
 */
export function platformShellFlags(shell: string, line: string): string[] | null {
  if (!IS_WIN) {
    return null;
  }
  const name = path.basename(shell).replace(/^[-]/, '').toLowerCase();
  if (name.startsWith('powershell') || name === 'pwsh' || name === 'pwsh.exe') {
    return ['-NoProfile', '-NonInteractive', '-Command', line];
  }
  return ['/d', '/s', '/c', '"' + line + '"'];
}

/**
 * Extra spawn options for Windows; an EMPTY object on POSIX.
 *
 * windowsHide stops a console window from flashing for every command the pane
 * runs. It is harmless on POSIX but is not set there, so the Linux spawn call
 * stays byte-for-byte what it was.
 */
export function platformSpawnOptions(): SpawnOptions {
  if (!IS_WIN) {
    return {};
  }
  return { windowsHide: true };
}

/**
 * Spawn a command, and on Windows make the child's kill() take the WHOLE TREE.
 *
 * cmdSession calls child.kill('SIGINT') from interrupt() and killChild(). On
 * Windows kill() is TerminateProcess on the DIRECT child only: the grandchildren
 * a build started survive, keep the stdout pipe's write end open, and the
 * 'close' event - the very event that ends the pane's running phase - never
 * fires. taskkill /T /F is the only reliable tree kill, and patching kill() here
 * covers both call sites without editing either of them.
 */
export function platformSpawn(
  shell: string,
  args: string[],
  options: SpawnOptions
): ChildProcess {
  const child = nodeSpawn(shell, args, options);
  if (!IS_WIN || typeof child.pid !== 'number') {
    return child;
  }

  const pid = child.pid;
  const originalKill = child.kill.bind(child);
  child.kill = ((): boolean => {
    // tsc sees an async child process, the caller sees the synchronous boolean
    // ChildProcess.kill() promises - the original kill() runs in the callback,
    // which is enough because the 'close' event is what the caller waits for.
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {
      try {
        originalKill();
      } catch {
        // Already exited: nothing left to terminate.
      }
    });
    return true;
  }) as ChildProcess['kill'];

  return child;
}
