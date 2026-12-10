/**
 * gitView.ts
 *
 * The Files tab's GIT VIEW. It narrates three verdicts, one after another:
 * whether git is installed, whether the shown directory is a repository (or
 * lives inside one), and - failing that - which of its IMMEDIATE sub-directories
 * are repositories. Once a repository is known, its changed files are listed.
 *
 * All probing happens in the MAIN process (see axle:gitScan / axle:gitStatus in
 * src/main.ts): the renderer is sandboxed and cannot spawn git. This module only
 * paints what came back, so it never needs to know how git is invoked.
 * Presentation lives in gitView.css.
 */
import './gitView.css';
import type {
  GitChange,
  GitCommitFile,
  GitCommitFilesResult,
  GitFileDiffResult,
  GitLogResult,
  GitResetFileResult,
  GitScanResult,
  GitStatusResult,
} from './preload';
import { renderDiffInto } from './diffView';
import {
  VIEW_ICON_PATHS,
  UP_ARROW_SVG,
  DOWN_ARROW_SVG,
  SCROLL_FIRST_ARROW_SVG,
  SCROLL_LAST_ARROW_SVG,
  MAXIMIZE_SVG,
  RESTORE_SVG,
  HISTORY_SVG,
} from './icons';

/** Options accepted by showGitView. */
export interface GitViewOptions {
  /** Container the view is painted into (the Files tab's listing body). */
  container: HTMLElement;
  /** Directory to inspect; empty asks main for the model's working directory. */
  dir: string;
  /** Model whose working directory is inspected when `dir` is empty. */
  modelName?: string;
  /** Called by the back button so the caller can restore its own listing. */
  onClose: () => void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Build a small stroke icon from path data, matching the viewer headers.
 *
 * This is the SAME convention the file editor, the image viewer, the path box,
 * the view space and the Files-tab row buttons use (see src/pathBox.ts): a 16x16
 * viewBox drawn at 14x14, no fill, `currentColor` stroke at 1.5 with round caps
 * and joins. Copying it here keeps this view's icons visually identical to every
 * other icon button in the application, and lets the CSS colour them through
 * `color`.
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

/** Back arrow: a shaft with a chevron head, drawn rather than typed. */
const ICON_BACK = ['M12.8 8H3.2', 'M7 3.8 2.8 8 7 12.2'];

/**
 * View glyph of a selected changed-file row: the open eye with its pupil.
 *
 * The paths come from src/icons.ts so this button is the SAME icon the Files
 * tab's highlighted row shows for its 'View' action - one glyph, two lists.
 * Only the outline lives there; the 16x16 viewBox and the 1.5 currentColor
 * stroke come from buildIcon above, exactly as for ICON_BACK.
 */
const ICON_VIEW = VIEW_ICON_PATHS;

/**
 * Reset glyph of a selected changed-file row: a counter-clockwise arrow.
 *
 * Drawn in the same path-data idiom as ICON_VIEW, so buildIcon supplies the
 * 16x16 viewBox and the 1.5 currentColor stroke and the button needs no SVG
 * of its own. The circle stands for 'go back to the committed state' and the
 * arrowhead at the top right makes the direction explicit, which is what a
 * reader recognises as undo/revert; the CSS tints it red on hover because the
 * action throws work away.
 */
const ICON_RESET = ['M13 8a5 5 0 1 1-1.6-3.6', 'M13.4 2.6v3.1h-3.1'];

/** The slice of the preload bridge this view needs. */
interface GitBridge {
  gitScan?: (dir?: string, modelName?: string) => Promise<GitScanResult>;
  gitStatus?: (repoDir: string, modelName?: string) => Promise<GitStatusResult>;
  /** The branch history, for the History pane under the changed-file list. */
  gitLog?: (repoDir: string, modelName?: string) => Promise<GitLogResult>;
  /** Both versions of one changed file, for the whole-file diff of a row. */
  gitFileDiff?: (
    repoDir: string,
    filePath: string,
    modelName?: string
  ) => Promise<GitFileDiffResult>;
  /** Discard one changed file: delete it when untracked, else restore from HEAD. */
  gitResetFile?: (
    repoDir: string,
    filePath: string,
    modelName?: string
  ) => Promise<GitResetFileResult>;
  /** The files one commit changed, for the files listed under a History row. */
  gitCommitFiles?: (
    repoDir: string,
    commit: string,
    modelName?: string
  ) => Promise<GitCommitFilesResult>;
  /** Both versions of one file AT A COMMIT, for the whole-file diff of a
   *  file listed under a History row. */
  gitCommitFileDiff?: (
    repoDir: string,
    commit: string,
    filePath: string,
    modelName?: string
  ) => Promise<GitFileDiffResult>;
}

/** Read the bridge (may be undefined during early startup). */
function getBridge(): GitBridge | undefined {
  return (window as unknown as { axle?: GitBridge }).axle;
}

/** Replace the view's body with a single hint line. */
function showHint(bodyEl: HTMLElement, text: string): void {
  bodyEl.innerHTML = '';
  const hint = document.createElement('div');
  hint.className = 'git-view-hint';
  hint.textContent = text;
  bodyEl.appendChild(hint);
}

/**
 * Human label of one porcelain status code.
 *
 * The code comes as the two index/worktree columns with spaces trimmed, so it
 * can be a single letter ('M'), a pair ('MM') or the untracked marker ('??').
 * The FIRST matching group wins, which is why the untracked test comes first: a
 * brand-new file must not be reported as 'added' (that means STAGED as new).
 */
function groupOf(status: string): { key: string; label: string } {
  if (status.indexOf('?') >= 0) {
    return { key: 'untracked', label: 'Untracked' };
  }
  if (status.indexOf('R') >= 0) {
    return { key: 'renamed', label: 'Renamed' };
  }
  if (status.indexOf('D') >= 0) {
    return { key: 'deleted', label: 'Deleted' };
  }
  if (status.indexOf('A') >= 0) {
    return { key: 'added', label: 'Added' };
  }
  return { key: 'modified', label: 'Modified' };
}

/** Normalize separators to '/' and drop trailing ones, for path comparison. */
function normalizeSeparators(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** Last segment of a path (either separator), used as the visible file name. */
function baseNameOf(p: string): string {
  const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return cut >= 0 ? p.slice(cut + 1) : p;
}

/** Join a repository root and a repo-relative path with a single '/'. */
function joinWithSlash(root: string, rel: string): string {
  const base = normalizeSeparators(root);
  if (!base) {
    return rel;
  }
  return base + '/' + rel;
}

/**
 * Path of `target` relative to `base`, always with '/' separators.
 *
 * The tooltip needs this because git reports paths relative to the REPOSITORY
 * ROOT while the reader thinks in terms of the WORKING DIRECTORY: the two differ
 * whenever a repository is nested inside the working directory, or when the
 * working directory is itself inside a repository (which yields leading '..').
 * Segments are compared case-insensitively, which is what Windows paths need and
 * which only differs on a case-sensitive filesystem when the paths really do.
 * When the two share no common root (a different drive) the absolute path is
 * returned, because no relative form exists.
 */
function relativeTo(base: string, target: string): string {
  const b = normalizeSeparators(base);
  const t = normalizeSeparators(target);
  if (!b || !t) {
    return t;
  }

  const bParts = b.split('/');
  const tParts = t.split('/');
  // Different Windows drive letters cannot be expressed relatively.
  if (
    bParts[0].toLowerCase() !== tParts[0].toLowerCase() &&
    /^[a-zA-Z]:$/.test(bParts[0])
  ) {
    return t;
  }

  let common = 0;
  while (
    common < bParts.length &&
    common < tParts.length &&
    bParts[common].toLowerCase() === tParts[common].toLowerCase()
  ) {
    common++;
  }

  const parts: string[] = [];
  for (let i = common; i < bParts.length; i++) {
    parts.push('..');
  }
  for (let i = common; i < tParts.length; i++) {
    parts.push(tParts[i]);
  }
  return parts.length > 0 ? parts.join('/') : '.';
}

/**
 * Render the changed files of one repository, grouped by kind.
 *
 * Grouping rather than one flat list keeps a large change set readable, and the
 * fixed order below puts the most frequent kinds first. An empty change set is
 * reported as such - that is the healthy answer, not an error.
 *
 * A row shows only the file NAME: a column of full paths is unreadable at this
 * width, and the name is what identifies the file. The complete path - expressed
 * relative to `workingDir`, so it reads the same way as the listing - is kept as
 * the row's tooltip, putting the location one hover away.
 */
function renderChanges(
  bodyEl: HTMLElement,
  changes: GitChange[],
  branch: string,
  repoRoot: string,
  workingDir: string
): void {
  bodyEl.innerHTML = '';

  if (changes.length === 0) {
    showHint(
      bodyEl,
      (branch ? 'On branch ' + branch + '. ' : '') + 'No changed files: the working tree is clean.'
    );
    return;
  }

  const order = ['modified', 'added', 'deleted', 'renamed', 'untracked'];
  const groups = new Map<string, { label: string; rows: GitChange[] }>();
  for (const change of changes) {
    const group = groupOf(change.status);
    const existing = groups.get(group.key);
    if (existing) {
      existing.rows.push(change);
    } else {
      groups.set(group.key, { label: group.label, rows: [change] });
    }
  }

  for (const key of order) {
    const group = groups.get(key);
    if (!group) {
      continue;
    }

    const section = document.createElement('div');
    section.className = 'git-view-section';

    const title = document.createElement('div');
    title.className = 'git-view-section-title';
    title.textContent = group.label + ' (' + group.rows.length + ')';
    section.appendChild(title);

    for (const row of group.rows) {
      const line = document.createElement('div');
      line.className = 'git-view-row';
      // The repo root and the REPO-RELATIVE path are what a whole-file diff has
      // to be asked for: git addresses blobs by them, and the row already knows
      // both. They travel on the element so the delegated click listener can
      // build the view button without re-deriving anything from the label.
      line.dataset.repoRoot = repoRoot;
      line.dataset.filePath = row.path;
      line.dataset.fileName = baseNameOf(row.path);

      const badge = document.createElement('span');
      badge.className = 'git-view-badge git-view-badge-' + key;
      badge.textContent = row.status;
      line.appendChild(badge);

      const pathEl = document.createElement('span');
      pathEl.className = 'git-view-path';
      pathEl.textContent = baseNameOf(row.path);
      pathEl.title = relativeTo(workingDir, joinWithSlash(repoRoot, row.path));
      line.appendChild(pathEl);

      section.appendChild(line);
    }

    bodyEl.appendChild(section);
  }
}

/**
 * Group the changed rows of a rendered diff grid into navigation hunks.
 *
 * Each logical diff ROW is TWO consecutive `.diff-line` cells - an origin cell
 * and a new cell, always appended together by renderDiffInto - so a cell's row
 * index is its position among the `.diff-line` children divided by two. Rows
 * whose cells carry the removed/added tint are CHANGED, and a maximal run of
 * changed rows is one hunk. The ORIGIN cell of a run's first row is returned as
 * the anchor: scrolling to it lines both panes up, because the two columns of a
 * row share the same top edge.
 *
 * Header and elision rows are not `.diff-line` cells, so the selector skips
 * them and they never split a run.
 */
function collectChangeHunks(body: HTMLElement): HTMLElement[] {
  const cells = Array.from(body.querySelectorAll<HTMLElement>('.diff-grid > .diff-line'));
  const changedRows: number[] = [];
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    if (
      cell.classList.contains('diff-line-removed') ||
      cell.classList.contains('diff-line-added')
    ) {
      const rowIndex = Math.floor(i / 2);
      if (changedRows.length === 0 || changedRows[changedRows.length - 1] !== rowIndex) {
        changedRows.push(rowIndex);
      }
    }
  }

  const hunks: HTMLElement[] = [];
  let previous = -2;
  for (const rowIndex of changedRows) {
    // A gap of more than one row starts a new hunk; adjacent rows join the run.
    if (rowIndex !== previous + 1) {
      const anchor = cells[rowIndex * 2];
      if (anchor) {
        hunks.push(anchor);
      }
    }
    previous = rowIndex;
  }
  return hunks;
}

/**
 * Show the diff of ONE whole file in a modal overlay.
 *
 * The two texts come from the main process (gitFileDiff): the HEAD version as
 * 'before' and the working-tree version as 'after'. Either side can be empty -
 * that is an added or a deleted file - and the renderer below already treats an
 * empty side as an empty document, so no special case is needed here.
 *
 * The side-by-side layout and the word-level highlighting are NOT reimplemented:
 * renderDiffInto (src/diffView.ts) draws exactly what a chat message's change
 * shows, so a file diff reads the same wherever it appears. The overlay only
 * supplies a container, a title and a way back.
 */
function openFileDiff(fileName: string, filePath: string, before: string, after: string): void {
  const overlay = document.createElement('div');
  overlay.className = 'git-view-diff-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'git-view-diff-dialog';

  const head = document.createElement('div');
  head.className = 'git-view-diff-head';

  const title = document.createElement('span');
  title.className = 'git-view-diff-title';
  title.textContent = fileName;
  title.title = filePath;
  head.appendChild(title);

  // Navigation strip: jump between the file's change hunks. It reuses the very
  // same arrow glyphs the left-column chat log uses for its floating jump
  // buttons (SCROLL_FIRST/LAST for the ends, UP/DOWN for step-by-step), so the
  // two surfaces read identically. The counter sits between the pairs, exactly
  // like the search box's 'n/total' readout.
  const nav = document.createElement('div');
  nav.className = 'git-view-diff-nav';

  const firstBtn = document.createElement('button');
  firstBtn.type = 'button';
  firstBtn.className = 'git-view-diff-navbtn';
  firstBtn.title = 'First change';
  firstBtn.innerHTML = SCROLL_FIRST_ARROW_SVG;

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'git-view-diff-navbtn';
  prevBtn.title = 'Previous change';
  prevBtn.innerHTML = UP_ARROW_SVG;

  const counter = document.createElement('span');
  counter.className = 'git-view-diff-counter';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'git-view-diff-navbtn';
  nextBtn.title = 'Next change';
  nextBtn.innerHTML = DOWN_ARROW_SVG;

  const lastBtn = document.createElement('button');
  lastBtn.type = 'button';
  lastBtn.className = 'git-view-diff-navbtn';
  lastBtn.title = 'Last change';
  lastBtn.innerHTML = SCROLL_LAST_ARROW_SVG;

  nav.appendChild(firstBtn);
  nav.appendChild(prevBtn);
  nav.appendChild(counter);
  nav.appendChild(nextBtn);
  nav.appendChild(lastBtn);
  head.appendChild(nav);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'git-view-diff-close';
  closeBtn.title = 'Close the diff';
  closeBtn.textContent = '\u00d7';
  // Maximize/restore toggle: the whole-file diff reads best at full size, so
  // the header carries a button that blows the dialog up to nearly the whole
  // viewport and back. It sits just left of Close, the last header control.
  const maximizeBtn = document.createElement('button');
  maximizeBtn.type = 'button';
  maximizeBtn.className = 'git-view-diff-navbtn';
  maximizeBtn.title = 'Maximize the diff';
  maximizeBtn.innerHTML = MAXIMIZE_SVG;
  head.appendChild(maximizeBtn);

  head.appendChild(closeBtn);

  dialog.appendChild(head);

  const body = document.createElement('div');
  body.className = 'git-view-diff-body';
  dialog.appendChild(body);

  // Attached BEFORE the diff is rendered: the scroll below measures nothing on
  // a detached container (every rect is zero until it is laid out).
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  // wholeFile: this dialog exists to show the FILE, not the few lines around
  // one change, so nothing is elided even in a long file.
  renderDiffInto(body, before, after, filePath, { wholeFile: true });

  // One hunk per contiguous run of changed rows (see collectChangeHunks).
  const hunks = collectChangeHunks(body);
  let cursor = 0;
  // Whether the dialog currently fills the viewport (the Maximize toggle).
  let maximized = false;

  /** Paint the 'n/total' readout and enable/disable the arrows at each end. */
  const updateCounter = (): void => {
    const total = hunks.length;
    if (total === 0) {
      counter.textContent = '0/0';
      firstBtn.disabled = true;
      prevBtn.disabled = true;
      nextBtn.disabled = true;
      lastBtn.disabled = true;
      return;
    }
    counter.textContent = cursor + 1 + '/' + total;
    firstBtn.disabled = cursor <= 0;
    // Keep every arrow CLICKABLE as long as there is at least one hunk. A file
    prevBtn.disabled = cursor <= 0;
    // with a single change - a brand-new or deleted file renders as one
    nextBtn.disabled = cursor >= total - 1;
    // contiguous block, i.e. ONE hunk - would otherwise leave all four buttons
    lastBtn.disabled = cursor >= total - 1;
  };

  /**
   * Index of the hunk nearest the framing line - one third down the body, the
   * very line frameHunk() puts the current hunk on. Measuring against the SAME
   * reference means a manual scroll reports exactly the hunk that is framed,
   * so the readout never disagrees with where the arrows would jump next.
   */
  const nearestHunk = (): number => {
    if (hunks.length === 0) {
      return 0;
    }
    const reference = body.getBoundingClientRect().top + Math.floor(body.clientHeight / 3);
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < hunks.length; i++) {
      const dist = Math.abs(hunks[i].getBoundingClientRect().top - reference);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    return best;
  };

  /**
   * Scroll the body so hunk `index` sits a third of the way down the dialog.
   *
   * Every row is rendered in a whole-file diff, so a long file starts thousands
   * of rows above the change: without framing, opening on a change showed a wall
   * of unchanged text and read as 'no diff at all'. The third-of-the-height gap
   * above the hunk gives context on BOTH sides, and the index is clamped so the
   * four arrows can never step past the first or last hunk.
   */
  const frameHunk = (index: number): void => {
    if (hunks.length === 0) {
      return;
    }
    cursor = Math.max(0, Math.min(hunks.length - 1, index));
    const anchor = hunks[cursor];
    const offset =
      anchor.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop;
    body.scrollTop = Math.max(0, offset - Math.floor(body.clientHeight / 3));
    updateCounter();
  };

  firstBtn.addEventListener('click', () => frameHunk(0));
  prevBtn.addEventListener('click', () => frameHunk(cursor - 1));
  nextBtn.addEventListener('click', () => frameHunk(cursor + 1));
  lastBtn.addEventListener('click', () => frameHunk(hunks.length - 1));

  // The readout also follows MANUAL scrolling: whichever hunk the reader has
  // scrolled to the framing line becomes the cursor, so the arrows always jump
  // relative to what is actually on screen.
  body.addEventListener('scroll', () => {
    const nearest = nearestHunk();
    if (nearest !== cursor) {
      cursor = nearest;
      updateCounter();
    }
  });

  // Open ON the first change, framed by a third of the dialog of context above
  // it. A file with no textual change (an added/deleted file renders every row
  // as changed, but an empty pair does not) still gets a valid '0/0' readout
  // with every arrow disabled.
  if (hunks.length > 0) {
    frameHunk(0);
  } else {
    updateCounter();
  }

  // One dismissal path for every way out (button, backdrop, Escape), so the
  // key listener can never outlive the overlay.
  const dismiss = (): void => {
    document.removeEventListener('keydown', onKeyDown);
    overlay.remove();
  };

  /** Escape closes the diff, matching the other modal surfaces in the app. */
  function onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
    }
  }

  closeBtn.addEventListener('click', () => dismiss());

  // Maximize/restore: toggling the modifier class resizes the dialog in CSS
  // (see gitView.css), and the icon flips to the opposite action. The body is
  // re-framed on the current hunk afterwards, because the body's height - and
  // with it the framing offset - changes the moment the dialog grows.
  maximizeBtn.addEventListener('click', () => {
    maximized = !maximized;
    dialog.classList.toggle('git-view-diff-dialog--maximized', maximized);
    if (maximized) {
      maximizeBtn.innerHTML = RESTORE_SVG;
      maximizeBtn.title = 'Restore the diff';
    } else {
      maximizeBtn.innerHTML = MAXIMIZE_SVG;
      maximizeBtn.title = 'Maximize the diff';
    }
    frameHunk(cursor);
  });
  // A press on the BACKDROP (not inside the dialog) closes it, which is the
  // behaviour every other dialog here has.
  overlay.addEventListener('click', (event) => {
    if (event.target === overlay) {
      dismiss();
    }
  });
  document.addEventListener('keydown', onKeyDown);
}

/**
 * Give a selected changed-file row its 'view whole file diff' button.
 *
 * The highlight already says WHICH file is selected; this button is the action
 * that belongs to it, exactly like the copy / view / edit strip the Files tab
 * attaches to its own highlighted row. Building it only on selection keeps the
 * list uncluttered: a large change set shows one button, on the row in focus.
 *
 * A button, not a click on the row itself: the row click is what SELECTS (and
 * that must stay a single, predictable action), so the diff needs its own hit
 * target. Its click is stopped from bubbling for the same reason the Files tab
 * stops its own row buttons - otherwise the press would also re-run selection.
 */
function attachRowViewAction(
  row: HTMLElement,
  modelName: string | undefined,
  refresh: () => void
): void {
  // IDEMPOTENT: clicking the already-selected row selects it again, and a
  // second pair of buttons would be appended on top of the first. Dropping the
  // previous ones keeps exactly one of each per row, so every click hits one
  // target once. Both classes are cleared because the strip now holds TWO
  // buttons and a stale reset icon must not outlive a re-selection either.
  const previous = row.querySelectorAll(':scope > .git-view-row-view, :scope > .git-view-row-reset');
  previous.forEach((stale) => stale.remove());

  const repoRoot = row.dataset.repoRoot || '';
  const filePath = row.dataset.filePath || '';
  const fileName = row.dataset.fileName || baseNameOf(filePath);
  if (!repoRoot || !filePath) {
    return;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'git-view-row-view';
  btn.title = 'View the whole-file diff of ' + fileName;
  // The SAME stroke icon the Files tab's highlighted row uses for 'View',
  // built by the same helper as this view's back arrow.
  btn.appendChild(buildIcon(ICON_VIEW));
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    const bridge = getBridge();
    if (!bridge || typeof bridge.gitFileDiff !== 'function') {
      window.alert('Git is unavailable: the application bridge is not ready.');
      return;
    }
    btn.disabled = true;
    void bridge
      .gitFileDiff(repoRoot, filePath, modelName)
      .then((result) => {
        btn.disabled = false;
        if (!result || !result.ok) {
          window.alert((result && result.error) || 'Unable to read this file for a diff.');
          return;
        }
        openFileDiff(fileName, filePath, result.before || '', result.after || '');
      })
      .catch((err: unknown) => {
        btn.disabled = false;
        const message = err instanceof Error ? err.message : String(err);
        window.alert('Reading the file failed: ' + message);
      });
  });

  row.appendChild(btn);

  // ---- Reset: discard this file's changes ----
  // Built AFTER the view button and inserted BEFORE it, so the DOM order - and
  // with it the left-to-right order in this flex row - is [reset] [view]: the
  // destructive action sits furthest from the row's edge, where a stray click
  // is least likely, and the familiar eye keeps the spot it always had.
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'git-view-row-reset';
  resetBtn.title = 'Discard the changes to ' + fileName;
  // A bridge without the reset call (an older preload during development) leaves
  // the icon visible but inert, which reads better than a button that vanishes.
  const resetBridge = getBridge();
  if (!resetBridge || typeof resetBridge.gitResetFile !== 'function') {
    resetBtn.disabled = true;
  }
  resetBtn.appendChild(buildIcon(ICON_RESET));
  resetBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const bridge = getBridge();
    if (!bridge || typeof bridge.gitResetFile !== 'function') {
      window.alert('Git is unavailable: the application bridge is not ready.');
      return;
    }
    // Destructive and not undoable, so it is confirmed by name first: the
    // reader must see WHICH file is about to lose its changes.
    const confirmed = window.confirm(
      'Discard all changes to ' + fileName + '? This cannot be undone.'
    );
    if (!confirmed) {
      return;
    }
    resetBtn.disabled = true;
    void bridge
      .gitResetFile(repoRoot, filePath, modelName)
      .then((result) => {
        resetBtn.disabled = false;
        if (!result || !result.ok) {
          window.alert((result && result.error) || 'Discarding the changes failed.');
          return;
        }
        // The file is clean now, so its row no longer describes a change: the
        // caller re-reads the repository and the row (with this button) goes.
        refresh();
      })
      .catch((err: unknown) => {
        resetBtn.disabled = false;
        const message = err instanceof Error ? err.message : String(err);
        window.alert('Discarding the changes failed: ' + message);
      });
  });
  row.insertBefore(resetBtn, btn);
}

/**
 * Paint the git view into `options.container` and return a handle that can
 * re-scan (used by the refresh button).
 *
 * The scan runs immediately: the caller only has to mount the view, and the
 * first verdict appears without any extra call.
 */
export function showGitView(options: GitViewOptions): { refresh: () => void } {
  const { container, dir, modelName, onClose } = options;

  // Base the changed-file tooltips are expressed against. It starts as the
  // requested directory and is replaced by what main actually resolved (a
  // relative path may be expanded, and an empty one becomes the process cwd), so
  // the tooltip reads the same way as the listing's own paths.
  let workingDir = dir;

  // Repository the History pane reads, kept in step with whatever repository
  // the body last resolved (a single repo, or the tree node most recently
  // expanded). Empty until the first status lands, which is also why the
  // History button stays inert until then.
  let activeRepo = '';

  // Which sub-directory repositories the reader has expanded. The tree is
  // REBUILT from scratch on every scan (a manual Refresh, the automatic
  // refresh when the view becomes visible), so the nodes themselves cannot
  // carry this state: without remembering it here, every refresh collapsed
  // whatever the reader had opened. Paths are pruned against each scan's
  // repository list, so a repository that disappears is forgotten too.
  const expandedRepos = new Set<string>();

  container.innerHTML = '';

  const root = document.createElement('div');
  root.className = 'git-view';

  // Disconnects the auto-refresh observers wired up further below. Assigned
  // once they exist; the back button runs it so they never outlive the view.
  let stopAutoRefresh: (() => void) | undefined = undefined;

  // ---- Header: back to the listing, the title, the branch and Refresh ----
  const head = document.createElement('div');
  head.className = 'git-view-head';

  const backBtn = document.createElement('button');
  backBtn.type = 'button';
  backBtn.className = 'git-view-back';
  backBtn.title = 'Back to the file listing';
  // Drawn, not a text arrow: the glyph sat on the text baseline and inherited a
  // font shape, while this matches the stroke icons used everywhere else in the
  // application (see buildIcon above).
  backBtn.appendChild(buildIcon(ICON_BACK));
  backBtn.addEventListener('click', () => {
    if (stopAutoRefresh) {
      stopAutoRefresh();
    }
    onClose();
  });
  head.appendChild(backBtn);

  // No 'Git' title: the toolbar button that opened this view already says what
  // it is, and the branch pill next to it carries the only header information
  // worth reading.
  const branchEl = document.createElement('span');
  branchEl.className = 'git-view-branch hidden';
  head.appendChild(branchEl);

  // Header actions, right-aligned as one group: History sits immediately LEFT
  // of Refresh, so the two repository-wide actions read together.
  const headActions = document.createElement('div');
  headActions.className = 'git-view-head-actions';

  const historyBtn = document.createElement('button');
  historyBtn.type = 'button';
  historyBtn.className = 'git-view-history-btn';
  historyBtn.title = 'History';
  historyBtn.innerHTML = HISTORY_SVG;
  headActions.appendChild(historyBtn);

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'git-view-refresh';
  refreshBtn.textContent = '\u21bb';
  refreshBtn.title = 'Re-check the repository';
  headActions.appendChild(refreshBtn);

  head.appendChild(headActions);

  root.appendChild(head);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'git-view-body';
  root.appendChild(bodyEl);

  // ---- History pane: the branch's own commits and the parent's before it ----
  // A grab bar plus a pane UNDER the changed-file list. Both start hidden: the
  // pane is opened from the header's History button, so a reader who never asks
  // for it keeps every pixel for the list. The bar drags the pane taller and
  // shorter; its height lives in a custom property on the root (see gitView.css).
  const splitter = document.createElement('div');
  splitter.className = 'git-view-splitter hidden';
  splitter.title = 'Drag to resize the history';
  root.appendChild(splitter);

  const historyPane = document.createElement('div');
  historyPane.className = 'git-view-history hidden';
  root.appendChild(historyPane);

  const historyHead = document.createElement('div');
  historyHead.className = 'git-view-history-head';
  historyPane.appendChild(historyHead);

  const historyTitle = document.createElement('span');
  historyTitle.className = 'git-view-history-title';
  historyTitle.textContent = 'History';
  historyHead.appendChild(historyTitle);

  const historyBranch = document.createElement('span');
  historyBranch.className = 'git-view-history-branch';
  historyHead.appendChild(historyBranch);

  const historyList = document.createElement('div');
  historyList.className = 'git-view-history-list';
  historyPane.appendChild(historyList);

  container.appendChild(root);

  /**
   * Highlight whichever list item was clicked.
   *
   * ONE delegated listener serves the whole body, so it covers the changed-file
   * rows AND the repository rows, including the ones built later inside a
   * collapsed node - no row has to be wired up individually, and the listener
   * survives every re-render because only the body's CHILDREN are replaced.
   *
   * A single selection is kept across the whole view: the previous highlight is
   * cleared by querying the container rather than remembering an element, so a
   * stale reference can never outlive a re-render. The repository row's own
   * expand/collapse handler still runs - this listener only paints.
   */
  bodyEl.addEventListener('click', (event) => {
    const origin = event.target;
    if (!(origin instanceof Element)) {
      return;
    }
    const row = origin.closest('.git-view-row, .git-view-repo-row');
    if (!(row instanceof HTMLElement)) {
      return;
    }
    container.querySelectorAll('.git-view-selected').forEach((previous) => {
      previous.classList.remove('git-view-selected');
      // The strip belongs to the SELECTION, so it goes with it: leaving it on a
      // deselected row would show an action for a file that is no longer the
      // one in focus. BOTH buttons are cleared - the strip now holds the view
      // and the reset icons - so deselecting can never strand one of them on a
      // row that no longer carries an action.
      previous
        .querySelectorAll(':scope > .git-view-row-view, :scope > .git-view-row-reset')
        .forEach((stale) => stale.remove());
    });
    row.classList.add('git-view-selected');

    // Only a CHANGED-FILE row can be diffed. A repository row keeps its own
    // click handler (expand/collapse) and gets no action button.
    if (row.classList.contains('git-view-row')) {
      // The reset button needs a way to re-read the repository once a file has
      // been discarded, because the row it sits on no longer describes a
      // change and has to leave the list. TWO containers hold changed-file
      // rows, and they refresh differently:
      //
      //  - a row of the FLAT listing is a direct child of bodyEl, which
      //    loadStatus refills from scratch, so asking it for the row's own
      //    repository is the precise refresh (loadStatus is declared further
      //    down this function; the closure only runs on a click, long after
      //    that declaration has been evaluated, so there is no temporal-dead-
      //    zone hazard);
      //  - a row inside a REPOSITORY TREE NODE lives in that node's private
      //    children container, filled by loadNode. loadStatus knows nothing
      //    about it - it would replace the whole body with a flat listing - so
      //    the discarded row is dropped where it stands instead. That is
      //    accurate immediately (the file is clean), and the next expand or
      //    manual Refresh re-reads the node anyway.
      const rowRepo = row.dataset.repoRoot || activeRepo;
      const refreshRow = (): void => {
        if (row.parentElement === bodyEl) {
          void loadStatus(rowRepo);
          return;
        }
        row.remove();
      };
      attachRowViewAction(row, modelName, refreshRow);
    }
  });

  /**
   * Read one repository's changes into its OWN tree node.
   *
   * Separate from loadStatus (which fills the whole body for a single
   * repository) because a tree node owns a children container of its own: the
   * rows must land inside that container, and the branch pill belongs to the
   * node's row rather than to the view header.
   */
  const loadNode = async (
    repoDir: string,
    children: HTMLElement,
    branchTag: HTMLElement
  ): Promise<void> => {
    const bridge = getBridge();
    if (!bridge || typeof bridge.gitStatus !== 'function') {
      showHint(children, 'Git is unavailable: the application bridge is not ready.');
      return;
    }

    showHint(children, 'Reading the repository...');

    let result: GitStatusResult;
    try {
      result = await bridge.gitStatus(repoDir, modelName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showHint(children, 'Reading the repository failed: ' + message);
      return;
    }

    const branch = result.branch || '';
    activeRepo = result.repoRoot || repoDir;
    // An open History pane follows the switch to this repository.
    syncHistoryRepo();
    branchTag.textContent = branch;
    branchTag.title = result.repoRoot || repoDir;
    branchTag.classList.toggle('hidden', !branch);

    if (!result.ok) {
      showHint(children, result.error || 'Reading the repository failed.');
      return;
    }

    renderChanges(children, result.changes || [], branch, result.repoRoot || repoDir, workingDir);
  };

  /**
   * List the repositories found one level below the working directory as a
   * VERTICAL TREE.
   *
   * Each repository is ONE tree node - a caret, its name and (once read) its
   * branch - with the changed files nested underneath it, so several projects
   * stay readable side by side instead of replacing one another. Expanding a
   * node reads its repository the FIRST time only; afterwards the rows are just
   * shown and hidden, so collapsing and re-expanding costs no git call.
   *
   * A SINGLE repository is expanded immediately: that is the common layout (a
   * working directory holding exactly one project), and asking the user to
   * confirm the only possible answer would be pure ceremony.
   */
  const showRepoTree = (repos: { name: string; path: string }[]): void => {
    bodyEl.innerHTML = '';

    const hint = document.createElement('div');
    hint.className = 'git-view-hint';
    hint.textContent =
      'This directory is not a repository. Its sub-directories that are:';
    bodyEl.appendChild(hint);

    const tree = document.createElement('div');
    tree.className = 'git-view-tree';

    for (const repo of repos) {
      const node = document.createElement('div');
      node.className = 'git-view-tree-node';
      // Which repository this node shows. The History button reads it from the
      // HIGHLIGHTED row, so the pane can follow the reader's selection instead
      // of whichever repository happened to be expanded last.
      node.dataset.repo = repo.path;

      const rowEl = document.createElement('div');
      rowEl.className = 'git-view-repo-row';
      rowEl.title = repo.path;

      const caret = document.createElement('span');
      caret.className = 'git-view-caret';
      caret.textContent = '\u25b8'; // collapsed triangle
      rowEl.appendChild(caret);

      const nameEl = document.createElement('span');
      nameEl.className = 'git-view-repo-name';
      nameEl.textContent = repo.name;
      rowEl.appendChild(nameEl);

      const branchTag = document.createElement('span');
      branchTag.className = 'git-view-branch git-view-branch-node hidden';
      rowEl.appendChild(branchTag);

      node.appendChild(rowEl);

      const children = document.createElement('div');
      children.className = 'git-view-repo-children hidden';
      node.appendChild(children);

      let loaded = false;
      rowEl.addEventListener('click', () => {
        // Already open: collapse it, keeping the rows for the next expand.
        if (!children.classList.contains('hidden')) {
          children.classList.add('hidden');
          caret.textContent = '\u25b8';
          // Forget it, so the next rebuild leaves it closed as the reader left it.
          expandedRepos.delete(repo.path);
          return;
        }

        children.classList.remove('hidden');
        caret.textContent = '\u25be'; // expanded triangle
        // Remember it, so a rebuild re-opens it instead of collapsing it.
        expandedRepos.add(repo.path);

        if (loaded) {
          // The rows are cached, so loadNode does NOT run again - but this node
          // is now the repository on screen, so the open History pane has to
          // follow it instead of keeping the previous project's log.
          activeRepo = repo.path;
          syncHistoryRepo();
          return;
        }
        loaded = true;
        void loadNode(repo.path, children, branchTag).catch(() => {
          // Let a failed read be retried by the next expand.
          loaded = false;
        });
      });

      tree.appendChild(node);
    }

    bodyEl.appendChild(tree);

    // Forget remembered repositories this scan no longer reports, so the set
    // cannot grow into a stale list of paths that were deleted on disk.
    const reported = new Set<string>();
    for (const repo of repos) {
      reported.add(repo.path);
    }
    for (const remembered of Array.from(expandedRepos)) {
      if (!reported.has(remembered)) {
        expandedRepos.delete(remembered);
      }
    }

    // Re-open what the reader had open. The tree is rebuilt on EVERY scan (a
    // manual Refresh, the automatic refresh when the view becomes visible), so
    // without this step each refresh collapsed every expanded project. A single
    // repository also opens at once - that is the common layout (a working
    // directory holding exactly one project), and asking the user to confirm
    // the only possible answer would be pure ceremony.
    //
    // Each row is clicked AT MOST once: the click runs the very same handler a
    // user would, so a second click would collapse what the first one opened.
    const nodes = tree.querySelectorAll(':scope > .git-view-tree-node');
    for (const nodeEl of Array.from(nodes)) {
      if (!(nodeEl instanceof HTMLElement)) {
        continue;
      }
      const repoPath = nodeEl.dataset.repo || '';
      if (repos.length !== 1 && !expandedRepos.has(repoPath)) {
        continue;
      }
      const row = nodeEl.querySelector(':scope > .git-view-repo-row');
      if (row instanceof HTMLElement) {
        row.click();
      }
    }
  };

  /** Read and render one repository's changed files. */
  const loadStatus = async (repoDir: string): Promise<void> => {
    const bridge = getBridge();
    if (!bridge || typeof bridge.gitStatus !== 'function') {
      showHint(bodyEl, 'Git is unavailable: the application bridge is not ready.');
      return;
    }

    showHint(bodyEl, 'Reading the repository...');

    let result: GitStatusResult;
    try {
      result = await bridge.gitStatus(repoDir, modelName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showHint(bodyEl, 'Reading the repository failed: ' + message);
      return;
    }

    const branch = result.branch || '';
    activeRepo = result.repoRoot || repoDir;
    // An open History pane follows the switch to this repository.
    syncHistoryRepo();
    branchEl.textContent = branch;
    branchEl.title = result.repoRoot || repoDir;
    branchEl.classList.toggle('hidden', !branch);

    if (!result.ok) {
      showHint(bodyEl, result.error || 'Reading the repository failed.');
      return;
    }

    renderChanges(bodyEl, result.changes || [], branch, result.repoRoot || repoDir, workingDir);
  };

  /** Probe the directory and render whichever verdict applies. */
  const scan = async (): Promise<void> => {
    const bridge = getBridge();
    if (!bridge || typeof bridge.gitScan !== 'function') {
      showHint(bodyEl, 'Git is unavailable: the application bridge is not ready.');
      return;
    }

    showHint(bodyEl, 'Checking git and this directory...');

    let result: GitScanResult;
    try {
      result = await bridge.gitScan(dir, modelName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showHint(bodyEl, 'Checking git failed: ' + message);
      return;
    }

    // Trust the directory MAIN resolved (it may have expanded a relative path or
    // fallen back to the process cwd), so the tooltips are measured from the
    // same place the changed files are reported against.
    workingDir = result.dir || workingDir;

    // Remote (ssh://) working directories are supported: the scan and the status
    // run git ON THE SERVER over the same cached SSH connection the Files tab
    // browses with, so they behave exactly like local ones. This reason is now
    // reserved for the case where SSH itself is unusable - an unknown server or
    // a host that cannot be reached - which is a connection problem, not a
    // missing feature.
    if (result.reason === 'remote') {
      branchEl.classList.add('hidden');
      showHint(
        bodyEl,
        'Cannot reach the remote server, so git cannot be read there. Check the SSH connection (or the server name) and try again.'
      );
      return;
    }

    if (!result.installed) {
      branchEl.classList.add('hidden');
      showHint(
        bodyEl,
        'Git is not installed (or not on PATH). Install it from https://git-scm.com/downloads and reload this view.'
      );
      return;
    }

    if (result.kind === 'repo') {
      await loadStatus(result.repoRoot || result.dir);
      return;
    }

    branchEl.classList.add('hidden');

    if (result.kind === 'subrepos') {
      // Every repository becomes its OWN tree node, and a single one is expanded
      // at once - so there is no special case to handle here.
      showRepoTree(result.repos || []);
      return;
    }

    showHint(bodyEl, 'No git repository here, and none in the sub-directories directly below it.');
  };

  // Repository whose history the pane currently shows. Tracking the
  // REPOSITORY rather than a bare 'loaded' flag is what lets the pane follow a
  // switch between the sub-directory repositories of a workspace: a reload
  // happens exactly when the shown repository is no longer the painted one.
  let historyRepo = '';

  /** Paint one line of the pane: a hint, usually while reading or on failure. */
  const historyHint = (text: string): void => {
    historyList.innerHTML = '';
    const hint = document.createElement('div');
    hint.className = 'git-view-hint';
    hint.textContent = text;
    historyList.appendChild(hint);
  };

  /** Format an ISO timestamp as a compact local 'YYYY-MM-DD HH:MM'. */
  const formatCommitDate = (iso: string): string => {
    const when = new Date(iso);
    if (Number.isNaN(when.getTime())) {
      return iso;
    }
    const pad = (n: number): string => (n < 10 ? '0' + n : String(n));
    return (
      when.getFullYear() +
      '-' +
      pad(when.getMonth() + 1) +
      '-' +
      pad(when.getDate()) +
      ' ' +
      pad(when.getHours()) +
      ':' +
      pad(when.getMinutes())
    );
  };

  /** Paint the commits of a log result: own first, then the inherited ones. */
  const renderHistory = (result: GitLogResult): void => {
    historyList.innerHTML = '';
    historyBranch.textContent = result.branch || '';
    historyBranch.title = result.parent
      ? 'Forked from ' + result.parent + (result.forkPoint || '')
      : 'No parent branch was found';
    historyBranch.classList.toggle('hidden', !result.branch);

    if (!result.ok) {
      historyHint(result.error || 'Reading the history failed.');
      return;
    }

    const commits = result.commits || [];
    if (commits.length === 0) {
      historyHint('This branch has no commits yet.');
      return;
    }

    let forkShown = false;
    for (const commit of commits) {
      // The boundary between what THIS branch did and what it inherited. The
      // list is ordered own-first, so the divider appears once, exactly where
      // own rows stop.
      if (!commit.own && !forkShown) {
        forkShown = true;
        const fork = document.createElement('div');
        fork.className = 'git-view-log-fork';
        fork.textContent = 'forked from ' + (result.parent || commit.branch || 'parent');
        historyList.appendChild(fork);
      }

      const row = document.createElement('div');
      row.className = 'git-view-log-row';
      row.title = commit.hash + ' - ' + commit.subject;
      // The hash travels on the element so the delegated click handler can ask
      // for THIS commit's files without re-deriving anything from the label.
      row.dataset.commit = commit.hash;

      const hashEl = document.createElement('span');
      hashEl.className = 'git-view-log-hash';
      hashEl.textContent = commit.shortHash;
      row.appendChild(hashEl);

      const subjectEl = document.createElement('span');
      subjectEl.className = 'git-view-log-subject';
      subjectEl.textContent = commit.subject;
      row.appendChild(subjectEl);

      if (!commit.own && commit.branch) {
        const tag = document.createElement('span');
        tag.className = 'git-view-log-branch';
        tag.textContent = commit.branch;
        row.appendChild(tag);
      }

      const meta = document.createElement('span');
      meta.className = 'git-view-log-meta';
      meta.textContent = commit.author + '  ' + formatCommitDate(commit.date);
      row.appendChild(meta);

      historyList.appendChild(row);
    }
  };

  /**
   * Show or hide the files a commit changed, under its log row.
   *
   * The row expands the FIRST time it is clicked: its files are read then and
   * cached in a container appended right after the row, so re-clicking the row
   * only toggles visibility (no second git call). The container holds one
   * `.git-view-commit-file` item per changed file; clicking ONE of those opens
   * the whole-file diff of that file AT THIS COMMIT, reusing openFileDiff so the
   * surface reads exactly like the changed-file list's diff.
   */
  const toggleCommitFiles = async (row: HTMLElement): Promise<void> => {
    const commit = row.dataset.commit || '';
    if (!commit) {
      return;
    }

    // The container lives right AFTER the row, so a toggle finds it at once.
    let filesEl = row.nextElementSibling;
    if (
      !(filesEl instanceof HTMLElement) ||
      !filesEl.classList.contains('git-view-commit-files')
    ) {
      filesEl = null;
    }

    // Already loaded: just show/hide it instead of reading the commit again.
    if (filesEl) {
      const nowHidden = filesEl.classList.toggle('hidden');
      row.classList.toggle('git-view-log-open', !nowHidden);
      return;
    }

    const bridge = getBridge();
    if (!bridge || typeof bridge.gitCommitFiles !== 'function') {
      window.alert('Git is unavailable: the application bridge is not ready.');
      return;
    }
    if (!activeRepo) {
      return;
    }

    // Build the container and paint a hint while the files are read.
    const container = document.createElement('div');
    container.className = 'git-view-commit-files';
    const hint = document.createElement('div');
    hint.className = 'git-view-hint';
    hint.textContent = 'Reading the commit files...';
    container.appendChild(hint);
    row.insertAdjacentElement('afterend', container);
    row.classList.add('git-view-log-open');

    let result: GitCommitFilesResult;
    try {
      result = await bridge.gitCommitFiles(activeRepo, commit, modelName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      hint.textContent = 'Reading the commit failed: ' + message;
      return;
    }

    if (!result || !result.ok) {
      hint.textContent = (result && result.error) || 'Reading the commit failed.';
      return;
    }

    const files: GitCommitFile[] = result.files || [];
    container.innerHTML = '';
    if (files.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'git-view-hint';
      empty.textContent = 'This commit changed no files (an empty commit).';
      container.appendChild(empty);
      return;
    }

    for (const file of files) {
      const item = document.createElement('div');
      item.className = 'git-view-commit-file';
      // The commit and the REPO-RELATIVE path travel on the element so the
      // delegated click listener can open THIS file's diff without re-deriving
      // anything from the label.
      item.dataset.commit = commit;
      item.dataset.filePath = file.path;
      item.dataset.fileName = baseNameOf(file.path);
      item.title = file.path;

      const badge = document.createElement('span');
      badge.className = 'git-view-badge git-view-badge-' + groupOf(file.status).key;
      badge.textContent = file.status;
      item.appendChild(badge);

      const nameEl = document.createElement('span');
      nameEl.className = 'git-view-path';
      nameEl.textContent = baseNameOf(file.path);
      item.appendChild(nameEl);

      container.appendChild(item);
    }
  };

  /**
   * Open the whole-file diff of one file AT A COMMIT, reusing openFileDiff.
   *
   * `before` is the commit's parent version and `after` the commit's own, so the
   * dialog shows exactly what this commit changed to the file - the same
   * side-by-side, word-highlighted surface the changed-file list opens.
   */
  const openCommitFile = async (item: HTMLElement): Promise<void> => {
    const commit = item.dataset.commit || '';
    const filePath = item.dataset.filePath || '';
    const fileName = item.dataset.fileName || baseNameOf(filePath);
    if (!commit || !filePath) {
      return;
    }

    const bridge = getBridge();
    if (!bridge || typeof bridge.gitCommitFileDiff !== 'function') {
      window.alert('Git is unavailable: the application bridge is not ready.');
      return;
    }
    if (!activeRepo) {
      return;
    }

    let result: GitFileDiffResult;
    try {
      result = await bridge.gitCommitFileDiff(activeRepo, commit, filePath, modelName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      window.alert('Reading the file failed: ' + message);
      return;
    }

    if (!result || !result.ok) {
      window.alert((result && result.error) || 'Unable to read this file for a diff.');
      return;
    }
    openFileDiff(fileName, filePath, result.before || '', result.after || '');
  };

  // ONE delegated listener serves the whole pane: a click on a log row toggles
  // its files, a click on one of those file items opens that file's diff at the
  // commit. Delegation survives every re-render because only the children are
  // replaced, never historyList itself.
  historyList.addEventListener('click', (event) => {
    const origin = event.target;
    if (!(origin instanceof Element)) {
      return;
    }
    const item = origin.closest('.git-view-commit-file');
    if (item instanceof HTMLElement) {
      void openCommitFile(item);
      return;
    }
    const row = origin.closest('.git-view-log-row');
    if (row instanceof HTMLElement) {
      void toggleCommitFiles(row);
    }
  });

  /** Read the branch history into the pane. `force` re-reads a loaded pane. */
  const loadHistory = async (force?: boolean): Promise<void> => {
    // Already painted for THIS repository (and not forced): nothing to do.
    // Comparing repositories - not a bare boolean - is what makes the pane
    // follow a switch between the sub-directory repositories of a workspace.
    if (!force && activeRepo && historyRepo === activeRepo) {
      return;
    }
    const bridge = getBridge();
    if (!bridge || typeof bridge.gitLog !== 'function') {
      historyHint('Git is unavailable: the application bridge is not ready.');
      return;
    }
    if (!activeRepo) {
      historyHint('Open a repository first: its history is read once one is shown.');
      return;
    }

    historyHint('Reading the history...');
    let result: GitLogResult;
    try {
      result = await bridge.gitLog(activeRepo, modelName);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      historyHint('Reading the history failed: ' + message);
      return;
    }
    historyRepo = activeRepo;
    renderHistory(result);
  };

  /**
   * The repository of the HIGHLIGHTED row, or '' when nothing is selected.
   *
   * A workspace lists several sub-directory repositories side by side, and the
   * reader's selection - not the last expansion - is what the History button
   * must honour: clicking a project's row and then History has to show THAT
   * project's log. Both row kinds live inside a `.git-view-tree-node` that
   * carries the repository path, so one `closest` answers for a repository row
   * and for a changed-file row alike. Flat (single-repository) mode has no such
   * node, so it returns '' and the caller keeps the repository it already has.
   */
  const highlightedRepo = (): string => {
    const selected = root.querySelector('.git-view-selected');
    if (!(selected instanceof HTMLElement)) {
      return '';
    }
    const node = selected.closest('.git-view-tree-node');
    if (!(node instanceof HTMLElement)) {
      return '';
    }
    return node.dataset.repo || '';
  };

  /**
   * Retarget the pane when the repository the view shows changes.
   *
   * The body can show a DIFFERENT repository without the pane knowing: a
   * workspace lists several sub-directory repositories, and expanding another
   * one only repaints the tree. Calling this after `activeRepo` moves lets the
   * open pane follow the switch instead of leaving the previous project's
   * history on screen. A closed pane is left alone - it re-reads when opened.
   */
  const syncHistoryRepo = (): void => {
    if (!historyPane.classList.contains('hidden')) {
      void loadHistory(false);
    }
  };

  /** Show or hide the pane (and its grab bar), loading it on the first open. */
  const toggleHistory = (open: boolean): void => {
    splitter.classList.toggle('hidden', !open);
    historyPane.classList.toggle('hidden', !open);
    historyBtn.classList.toggle('active', open);
    if (open) {
      void loadHistory(false);
    }
  };

  historyBtn.addEventListener('click', () => {
    // The HIGHLIGHTED folder wins over the repository that happens to be
    // expanded: in a workspace of several projects, clicking a project's row
    // and then History must show THAT project's log. With nothing selected the
    // last shown repository stays, which is what a single-repository view and
    // a freshly opened workspace both want.
    const highlighted = highlightedRepo();
    if (highlighted) {
      activeRepo = highlighted;
    }
    toggleHistory(historyPane.classList.contains('hidden'));
  });

  // Drag the grab bar to size the pane. The height lives in a custom property
  // on the root, so the CSS owns the default and the drag only overrides it;
  // the clamp leaves the changed-file list at least 200px so the pane can never
  // swallow the list it sits under.
  splitter.addEventListener('pointerdown', (event: PointerEvent) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    splitter.setPointerCapture(event.pointerId);
    splitter.classList.add('git-view-splitter-active');

    const startY = event.clientY;
    const startHeight = historyPane.getBoundingClientRect().height;
    const maxHeight = Math.max(120, root.clientHeight - 200);

    const onMove = (move: PointerEvent): void => {
      // Dragging UP grows the pane (it is anchored to the bottom of the view).
      const next = Math.min(maxHeight, Math.max(120, startHeight + (startY - move.clientY)));
      root.style.setProperty('--git-view-hist-h', Math.round(next) + 'px');
    };
    const onUp = (): void => {
      splitter.classList.remove('git-view-splitter-active');
      splitter.removeEventListener('pointermove', onMove);
      splitter.removeEventListener('pointerup', onUp);
      splitter.removeEventListener('pointercancel', onUp);
    };

    splitter.addEventListener('pointermove', onMove);
    splitter.addEventListener('pointerup', onUp);
    splitter.addEventListener('pointercancel', onUp);
  });

  // Refresh re-reads the repository; when the History pane is open it re-reads
  // that too, because the branch may have moved since it was painted.
  const refreshAll = (): void => {
    void scan().then(() => {
      if (!historyPane.classList.contains('hidden')) {
        return loadHistory(true);
      }
      return undefined;
    });
  };

  refreshBtn.addEventListener('click', () => {
    refreshAll();
  });

  // ---- Auto refresh whenever the view becomes VISIBLE or is re-laid out ----
  // A tab switch back to the git view, or the view space being extended (the
  // splitter dragged, the window resized), changes nothing about the repository
  // itself - but the files on screen are stale the moment the reader looks
  // again, and asking them to press Refresh for that is pure ceremony. Two
  // observers cover both cases: an IntersectionObserver reports visibility (a
  // hidden tab's root stops intersecting) and a ResizeObserver reports the
  // extend. Both funnel into ONE debounced re-scan so a burst of layout events
  // costs a single git call.
  let onScreen = false;
  // Whether each observer has reported once already. The FIRST notification of
  // both is nothing but the initial layout, which the mount scan at the bottom
  // already covers, so it only seeds the state and never reads git again.
  let visibilitySeeded = false;
  let sizeSeeded = false;
  let pendingTimer: number | undefined = undefined;

  /** Re-scan once the layout settles, but only while the view is on screen. */
  const scheduleAutoRefresh = (): void => {
    if (!onScreen || pendingTimer !== undefined) {
      return;
    }
    pendingTimer = window.setTimeout(() => {
      pendingTimer = undefined;
      // The view may have been hidden or torn down while the timer ran.
      if (!onScreen || !root.isConnected) {
        return;
      }
      refreshAll();
    }, 250);
  };

  const visibilityObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const visible = entry.isIntersecting;
      // First report: seed the state without refreshing (see above).
      if (!visibilitySeeded) {
        visibilitySeeded = true;
        onScreen = visible;
        continue;
      }
      if (visible === onScreen) {
        continue;
      }
      onScreen = visible;
      // Only BECOMING visible refreshes: hiding the tab must not read git.
      if (visible) {
        scheduleAutoRefresh();
      }
    }
  });
  visibilityObserver.observe(root);

  const sizeObserver = new ResizeObserver(() => {
    // The first notification is the initial layout, which the mount scan
    // already covers - and a resize delivered while hidden is not a reason to
    // read git.
    if (!sizeSeeded) {
      sizeSeeded = true;
      return;
    }
    if (!onScreen) {
      return;
    }
    scheduleAutoRefresh();
  });
  sizeObserver.observe(root);

  stopAutoRefresh = (): void => {
    visibilityObserver.disconnect();
    sizeObserver.disconnect();
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer);
      pendingTimer = undefined;
    }
  };

  void scan();

  return {
    refresh: () => {
      refreshAll();
    },
  };
}
