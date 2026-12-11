/**
 * fileRefresh.ts - the 500 ms refresh thread for every file the app is showing.
 *
 * A view can go stale: an agent task, a build or the user's own terminal may
 * rewrite a file while the view space (src/viewSpace.ts) or the code editor
 * (src/fileEditor.ts) still draws the copy it read when the tab was opened.
 * This module re-reads each open file through the main process every 500 ms and
 * hands the bytes back to whoever is drawing it, so a view-only tab, an
 * editable tab and a floating dialog all converge on what the file says NOW.
 *
 * ONE TIMER, MANY TARGETS.
 *
 * 'Refresh each open file every 500 ms' has an obvious reading - one interval
 * per file - and that is exactly what this module does NOT do. N intervals
 * drift apart, survive the tab that created them and, the real cost, read the
 * SAME path N times per tick when a tab and the floating dialog toggled out of
 * it show one file. Instead a single 500 ms interval groups the targets by
 * path, reads each DISTINCT path once and fans the payload out to every target
 * on it. Every open file is still refreshed every 500 ms; only the duplicated
 * work is gone.
 *
 * WHO REGISTERS
 *
 *   - TEXT surfaces register THEMSELVES, from inside openFileEditor and
 *     openVimTextPane, so a view-space tab and the floating dialog it was
 *     toggled into are covered by one code path with no help from the host;
 *   - MARKDOWN and IMAGE tabs are registered by src/viewSpace.ts, because those
 *     panels are built there and their files go through a different reader;
 *   - the HTML preview (src/htmlPreview.ts) is DELIBERATELY never registered.
 *     It is a modal <webview> that loads its own file:// URL (or a blob: URL
 *     built from the source), so refreshing it would mean reloading a whole
 *     document - a visible flash - and a remote preview would have to rebuild
 *     its blob URL. RefreshKind has no 'html' member, so the ticker cannot
 *     reach it even by mistake.
 *
 * LIFETIME
 *
 *   setFileRefreshActive(true)   the view space was EXTENDED
 *   setFileRefreshActive(false)  the view space was closed, emptied, or its
 *                                model / working directory changed
 *
 * The interval exists only while the thread is active AND at least one target
 * is registered, so closing the area destroys the thread and a file opened into
 * a closed area can never start one.
 *
 * NOTE: this is RENDERER code. Like src/viewSpace.ts and src/filesTab.ts it
 * declares the slice of window.axle it needs instead of importing
 * src/common/common.ts, which pulls in fs and ssh2.
 */

/** How a target wants its file re-read. There is no 'html' on purpose. */
export type RefreshKind = 'text' | 'markdown' | 'image';

/** What one tick hands to a target. Only one shape is ever populated. */
export interface RefreshPayload {
  /** text / markdown: the file's raw source. */
  content?: string;
  /** image: the MIME type and the base64 bytes. */
  mimeType?: string;
  base64?: string;
}

/** One open view asking to be kept in step with its file on disk. */
export interface RefreshTarget {
  /** Full path, exactly as it is read back. */
  filePath: string;
  /** Which reader to use for this file. */
  kind: RefreshKind;
  /** Adopt freshly read bytes. MUST be a no-op when they did not change. */
  apply: (payload: RefreshPayload) => void;
  /**
   * True when this target must not be touched right now: a dirty buffer, an
   * in-flight save, a surface being remounted mid-toggle.
   *
   * Evaluated BEFORE the read, so a path whose only owners are all busy costs
   * no IPC at all while the user is editing it.
   */
  skip?: () => boolean;
}

/** The subset of window.axle this module needs. */
interface RefreshBridge {
  readFileRaw?(
    filePath: string
  ): Promise<{ ok: boolean; content?: string; error?: string; }>;
  readImageFile?(
    filePath: string
  ): Promise<{ ok: boolean; base64?: string; mimeType?: string; error?: string; }>;
}

/** How often every open file is re-read. */
const TICK_MS = 500;

/** Every live target, in registration order. */
const targets = new Set<RefreshTarget>();

/**
 * Last payload APPLIED, per path.
 *
 * Comparing against it is what keeps an unchanged file from being re-applied
 * twice a second: an identical read fires no callback at all, so a caret, a
 * scroll offset and a rendered document are only disturbed when the bytes
 * really differ. The entry is dropped when the last target of a path goes away,
 * so a file reopened later starts from a clean slate.
 */
const lastPayload = new Map<string, RefreshPayload>();

/**
 * Paths whose CURRENT read failure has already been logged.
 *
 * A file that is briefly locked, renamed or half-written fails the same way on
 * every tick; logging that twice a second would bury the application log. A
 * success clears the entry, so a later failure is reported again.
 */
const failedPaths = new Set<string>();

let timer: number | null = null;
let active = false;
let ticking = false;

/** Read the bridge (it may be undefined during early startup). */
function getBridge(): RefreshBridge | undefined {
  return (window as unknown as { axle?: RefreshBridge }).axle;
}

/**
 * Start or stop the interval so it runs exactly when it should.
 *
 * Called after every change to either condition (the active flag, the target
 * count), so no path can leave a stray timer behind. Starting also kicks one
 * immediate read: a file opened now is checked now, instead of half a second
 * later, and the payload is identical to what the caller just loaded, so the
 * apply step is a cheap no-op.
 */
function syncTimer(): void {
  const shouldRun = active && targets.size > 0;

  if (shouldRun) {
    if (timer === null) {
      timer = window.setInterval(() => {
        void tick();
      }, TICK_MS);
      void tick();
    }
    return;
  }

  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

/** True when this path still has at least one registered target. */
function pathIsWatched(filePath: string): boolean {
  for (const other of targets) {
    if (other.filePath === filePath) {
      return true;
    }
  }
  return false;
}

/**
 * Register one open view and return its unsubscribe thunk.
 *
 * The thunk is idempotent, so a surface may call it from both its own dispose
 * path and its host's teardown without double-removing anything. The cached
 * payload for the path is dropped on registration, because a target that has
 * just appeared has never seen the current bytes and must get one fan-out even
 * when nothing changed since the previous tick.
 */
export function registerRefreshTarget(target: RefreshTarget): () => void {
  targets.add(target);
  lastPayload.delete(target.filePath);
  failedPaths.delete(target.filePath);
  syncTimer();

  let registered = true;
  return () => {
    if (!registered) {
      return;
    }
    registered = false;
    targets.delete(target);
    // Forget the cached payload ONLY when nobody else watches this path, so a
    // floating dialog closing does not force the tab behind it to re-apply.
    if (!pathIsWatched(target.filePath)) {
      lastPayload.delete(target.filePath);
      failedPaths.delete(target.filePath);
    }
    syncTimer();
  };
}

/**
 * Start or destroy the thread, owned by the view space's own lifetime.
 *
 * Called with true when the area is extended and with false when it is closed,
 * emptied, or its model / working directory changes. Idempotent, so the several
 * reveal paths and the several teardown paths may all call it.
 */
export function setFileRefreshActive(on: boolean): void {
  if (active === on) {
    return;
  }
  active = on;
  syncTimer();
}

/** True while the thread is allowed to run (the view space is extended). */
export function isFileRefreshActive(): boolean {
  return active;
}

/** How many views are currently registered (diagnostics / tests). */
export function refreshTargetCount(): number {
  return targets.size;
}

/**
 * Compare two payloads field by field.
 *
 * Only one SHAPE is ever populated for a given kind, so this stays short: a
 * text tick carries `content`, an image tick carries the MIME type and the
 * base64 bytes.
 */
function samePayload(a: RefreshPayload, b: RefreshPayload): boolean {
  return (
    a.content === b.content &&
    a.mimeType === b.mimeType &&
    a.base64 === b.base64
  );
}

/** Log a read failure once per path, until the next success. */
function reportFailure(filePath: string, reason: string): void {
  if (failedPaths.has(filePath)) {
    return;
  }
  failedPaths.add(filePath);
  console.warn('[fileRefresh] Unable to refresh', filePath, reason);
}

/**
 * Read one path through the guarded main-process channels.
 *
 * Returns null for anything that is not a usable payload, so the caller can
 * simply skip the fan-out: a failed read must never be mistaken for an EMPTY
 * file, or a locked file would blank the view it belongs to.
 */
async function readPayload(
  kind: RefreshKind,
  filePath: string
): Promise<RefreshPayload | null> {
  const bridge = getBridge();
  if (!bridge) {
    return null;
  }

  try {
    if (kind === 'image') {
      if (typeof bridge.readImageFile !== 'function') {
        return null;
      }
      const read = await bridge.readImageFile(filePath);
      if (
        !read ||
        !read.ok ||
        typeof read.base64 !== 'string' ||
        typeof read.mimeType !== 'string'
      ) {
        reportFailure(filePath, (read && read.error) || 'unreadable image');
        return null;
      }
      failedPaths.delete(filePath);
      return { base64: read.base64, mimeType: read.mimeType };
    }

    if (typeof bridge.readFileRaw !== 'function') {
      return null;
    }
    const read = await bridge.readFileRaw(filePath);
    if (!read || !read.ok || typeof read.content !== 'string') {
      reportFailure(filePath, (read && read.error) || 'unreadable file');
      return null;
    }
    failedPaths.delete(filePath);
    return { content: read.content };
  } catch (error) {
    reportFailure(
      filePath,
      error instanceof Error ? error.message : String(error)
    );
    return null;
  }
}

/**
 * One refresh pass over every registered file.
 *
 * Grouped by path so a file shown twice is read once, filtered by `skip()` so a
 * buffer the user is editing is never touched, and compared against the last
 * applied payload so an unchanged file produces no callback at all. A slow IPC
 * round trip cannot stack passes: `ticking` is cleared in the finally block, and
 * a pass that is still running simply skips the next tick.
 */
async function tick(): Promise<void> {
  if (ticking || !active || targets.size === 0) {
    return;
  }
  // A backgrounded window does not need two reads a second per file; the first
  // tick after it becomes visible again catches everything up at once.
  if (document.hidden) {
    return;
  }

  ticking = true;
  try {
    const byPath = new Map<string, RefreshTarget[]>();
    for (const target of targets) {
      const list = byPath.get(target.filePath);
      if (list) {
        list.push(target);
      } else {
        byPath.set(target.filePath, [target]);
      }
    }

    for (const [filePath, list] of byPath) {
      const live: RefreshTarget[] = [];
      for (const target of list) {
        if (target.skip && target.skip()) {
          continue;
        }
        live.push(target);
      }
      if (live.length === 0) {
        continue;
      }

      const payload = await readPayload(live[0].kind, filePath);
      if (!payload) {
        continue;
      }

      const previous = lastPayload.get(filePath);
      if (previous && samePayload(previous, payload)) {
        continue;
      }
      // Recorded BEFORE the fan-out, so a target that re-enters the ticker (a
      // surface remounted by the apply step) cannot cause a second pass.
      lastPayload.set(filePath, payload);

      for (const target of live) {
        try {
          target.apply(payload);
        } catch (error) {
          console.error('[fileRefresh] Refresh handler failed', filePath, error);
        }
      }
    }
  } finally {
    ticking = false;
  }
}
