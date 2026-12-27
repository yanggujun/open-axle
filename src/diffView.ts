/**
 * Side-by-side diff view for the left-column chat log.
 *
 * The `change_file` skill (src/skills/file-changer/file-changer.ts) reports a
 * successful edit with `format = 'diff'` and `misc = { origin, new, path }` -
 * the full text of the file BEFORE and AFTER the change, plus the PATH that was
 * written. agent.ts forwards them to the UI as a Protocol, and renderer.ts
 * (handleResponse -> renderMessageInto) hands them to renderDiffInto(), which
 * prints the path as a single line above the grid and paints the two texts side
 * by side inside the message bubble:
 *
 *   /home/me/project/src/app.ts        <- the edited file's path
 *   +--------------------------+--------------------------+
 *   | Original                 | New                      |
 *   +--------------------------+--------------------------+
 *   | 1  # Title               | 1  # Title               |
 *   | 2  the old line          | 2  the new line          |
 *   +--------------------------+--------------------------+
 *
 * Differences are highlighted twice over: a changed LINE gets a red tint on
 * the left / a green tint on the right, and the differing WORDS inside those
 * lines are highlighted more strongly. All cells are appended to ONE CSS grid,
 * so the two sides stay row-aligned however either side wraps.
 *
 * Dependency-free and DOM-only: every piece of file content is written through
 * textContent (never innerHTML), so untrusted file text can never inject
 * markup.
 */

// Presentation lives in its own stylesheet, next to this module (see the import
// block at the top of src/renderer.ts for the same pattern).
import './diffView.css';

/**
 * How many UNCHANGED lines are kept above the first change and below the last
 * one.
 *
 * A diff of a whole file would spend most of the view on text that did not
 * change, so only this much context is rendered around the change itself and
 * the omitted regions collapse into a .diff-elision marker. The counting for
 * the summary still covers EVERY row, so the reported totals stay exact.
 */
const CONTEXT_LINES = 10;

/** Beyond this many lines on either side, word-level diffing is skipped. */
const WORD_DIFF_MAX_LINES = 2000;

/**
 * Edit-distance budget for the Myers pass, applied to the head/tail-TRIMMED
 * middle only.
 *
 * Myers is O(ND) in the number of lines N and the number of LINE EDITS D, so
 * the length of the unchanged stretch BETWEEN two changes costs nothing: a
 * edit near the top of a 3,000-line file plus another near the bottom still
 * only needs D = 4.
 *
 * That is exactly the case the previous quadratic table could not handle. Its
 * budget was measured in CELLS (lenA * lenB), so two changes far apart defeated
 * BOTH the head and the tail trim, left the whole file as the 'middle',
 * overflowed the budget and were reported as a wholesale replacement - i.e. a
 * diff in which the entire file looked changed, which is the symptom this
 * budget exists to make impossible.
 *
 * Only a middle with more edits than this can reach the cap, and then
 * diffRange() splits it in half and diffs each half instead of claiming that two
 * differing lines are equal.
 */
const MYERS_MAX_EDITS = 1000;

interface DiffRow {
  leftNo: number | null;
  rightNo: number | null;
  leftText: string | null;
  rightText: string | null;
  changed: boolean;
}

interface TokenPart {
  text: string;
  changed: boolean;
}

type DiffOp = { op: 'eq' | 'del' | 'ins'; ai: number; bi: number };

function splitLines(text: string): string[] {
  if (!text) return [];
  return text.replace(/\r\n?/g, '\n').split('\n');
}

function tokenize(line: string): string[] {
  const tokens = line.match(/\s+|[^\s]+/g);
  return tokens ? tokens : [];
}

/**
 * How deep the overflow split of diffRange() may recurse.
 *
 * Ten levels is enough to cut any realistic file down to a few lines, and the
 * edit budget halves at every level, so the total work stays bounded.
 */
const MAX_SPLIT_DEPTH = 10;

/**
 * Diff two comparable arrays into a list of edit operations:
 * 'eq' keeps a pair, 'del' exists only on the left, 'ins' only on the right.
 *
 * The identical HEAD and TAIL are trimmed away FIRST and only the middle is
 * handed to the Myers pass. That trim is what keeps an ordinary whole-file diff
 * cheap: a one-line edit in a 3,000-line file leaves a handful of middle lines.
 *
 * The middle is diffed with MYERS' O(ND) ALGORITHM, whose cost depends on the
 * number of LINE EDITS (D) and not on the size of the rectangle it is applied
 * to. That is the fix for a diff that showed the WHOLE FILE as changed: two
 * changes far apart - one near the top, one near the bottom - defeat BOTH trims,
 * so the middle was the entire file, and the quadratic LCS table this replaces
 * had no room for it at all. It ran out of its cell budget and reported every
 * line as replaced, which is the symptom.
 *
 * Only a middle needing more edits than the budget (a genuinely enormous change,
 * thousands of differing lines) gives up: it is SPLIT IN HALF and each half is
 * diffed on its own, which stays exact whenever the halves fit. The last resort
 * - a range that will not fit at any depth - is reported as a wholesale
 * replacement. That fallback never claims two different lines are equal, so the
 * view can never mislead about the content.
 */
function diffArrays<T>(a: T[], b: T[]): DiffOp[] {
  const ops: DiffOp[] = [];
  diffRange(a, 0, a.length, b, 0, b.length, ops, 0, MYERS_MAX_EDITS);
  return ops;
}

/**
 * Diff a[aLo..aHi) against b[bLo..bHi), appending the edit operations to `ops`.
 *
 * The identical head and tail of THIS range are trimmed first (they cost
 * nothing and shrink whatever the Myers pass has to look at), then the middle
 * is diffed with `editBudget` edits allowed. A middle that needs more than that
 * is split in half and each half gets half the budget, so the work stays
 * bounded: an edit cap of D costs O(D^2) work, and the two halves cost
 * O((D/2)^2) each - the total falls as the recursion deepens.
 *
 * Every 'eq' operation this emits pairs two lines that really are equal; a range
 * that reaches MAX_SPLIT_DEPTH is reported as a wholesale replacement instead
 * of inventing pairs.
 */
function diffRange<T>(
  a: T[],
  aLo: number,
  aHi: number,
  b: T[],
  bLo: number,
  bHi: number,
  ops: DiffOp[],
  depth: number,
  editBudget: number
): void {
  // ---- 1. Identical head (lines that match from the top of both ranges). ----
  let head = 0;
  while (aLo + head < aHi && bLo + head < bHi && a[aLo + head] === b[bLo + head]) {
    head += 1;
  }
  for (let i = 0; i < head; i++) {
    ops.push({ op: 'eq', ai: aLo + i, bi: bLo + i });
  }
  aLo += head;
  bLo += head;

  // ---- 2. Identical tail (never allowed to overlap the head). ----
  let tail = 0;
  while (
    aHi - 1 - tail >= aLo &&
    bHi - 1 - tail >= bLo &&
    a[aHi - 1 - tail] === b[bHi - 1 - tail]
  ) {
    tail += 1;
  }
  aHi -= tail;
  bHi -= tail;

  const lenA = aHi - aLo;
  const lenB = bHi - bLo;

  if (lenA === 0) {
    for (let j = 0; j < lenB; j++) {
      ops.push({ op: 'ins', ai: aLo, bi: bLo + j });
    }
  } else if (lenB === 0) {
    for (let i = 0; i < lenA; i++) {
      ops.push({ op: 'del', ai: aLo + i, bi: bLo });
    }
  } else {
    // ---- 3. The middle: the only region that needs a real diff. ----
    const script = myersRange(a, aLo, aHi, b, bLo, bHi, editBudget);
    if (script !== null) {
      for (const op of script) {
        ops.push(op);
      }
    } else if (depth < MAX_SPLIT_DEPTH && lenA >= 2 && lenB >= 2) {
      // More edits than this budget allows: cut BOTH sides in half and diff the
      // halves on their own. A pair an operation claims is still a real match.
      const midA = aLo + Math.floor(lenA / 2);
      const midB = bLo + Math.floor(lenB / 2);
      const halfBudget = Math.max(1, Math.floor(editBudget / 2));
      diffRange(a, aLo, midA, b, bLo, midB, ops, depth + 1, halfBudget);
      diffRange(a, midA, aHi, b, midB, bHi, ops, depth + 1, halfBudget);
    } else {
      // Budget exhausted at the deepest permitted split: report the range as
      // replaced wholesale. Never emit an 'eq' pair here, or different lines
      // would look identical.
      for (let i = 0; i < lenA; i++) {
        ops.push({ op: 'del', ai: aLo + i, bi: bLo });
      }
      for (let j = 0; j < lenB; j++) {
        ops.push({ op: 'ins', ai: aHi, bi: bLo + j });
      }
    }
  }

  // ---- 4. The identical tail, restored at its true absolute indices. ----
  for (let t = 0; t < tail; t++) {
    ops.push({ op: 'eq', ai: aHi + t, bi: bHi + t });
  }
}

/**
 * Myers' O(ND) diff of a[aLo..aHi) against b[bLo..bHi).
 *
 * Returns the edit script, or null when more than `editBudget` edits would be
 * needed to explain the two ranges - in which case the caller splits or gives
 * up, and nothing is claimed about the content.
 *
 * The cost is O(D^2) in the number of EDITS D, not in the size of the rectangle:
 * each of the D rounds walks the O(D) diagonals, and the snake loop only ever
 * advances along matching lines. That is why a big file with two far-apart
 * changes is cheap here while it was impossible for the quadratic table, and
 * why a cap is still needed: a completely rewritten file has an edit count of
 * the order of its line count.
 *
 * V is the classic 'furthest x reached on diagonal k' array from the Myers
 * paper, indexed k + offset. One snapshot per round is kept so the path can be
 * walked back from (n, m) to (0, 0) - the memory is O(D^2), which is what makes
 * the cap matter for memory as well as for time.
 */
function myersRange<T>(
  a: T[],
  aLo: number,
  aHi: number,
  b: T[],
  bLo: number,
  bHi: number,
  editBudget: number
): DiffOp[] | null {
  const n = aHi - aLo;
  const m = bHi - bLo;
  const maxEdits = Math.min(editBudget, n + m);
  const offset = maxEdits + 1;
  const v = new Int32Array(2 * maxEdits + 3);
  const trace: Int32Array[] = [];
  let found = -1;

  for (let d = 0; d <= maxEdits; d++) {
    // Snapshot BEFORE walking this round, so trace[d] is the state after d - 1
    // rounds - which is what the backtrack below reads.
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && y >= 0 && a[aLo + x] === b[bLo + y]) {
        x += 1;
        y += 1;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    if (found !== -1) {
      break;
    }
  }

  if (found === -1) {
    return null;
  }

  // Walk the path back from (n, m) to (0, 0), emitting each step in reverse.
  const reversed: DiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d];
    const k = x - y;
    let previousK: number;
    if (k === -d || (k !== d && previous[k - 1 + offset] < previous[k + 1 + offset])) {
      previousK = k + 1;
    } else {
      previousK = k - 1;
    }
    const previousX = previous[previousK + offset];
    const previousY = previousX - previousK;

    // Undo the snake: every step here is a line the two sides agree on.
    while (x > previousX && y > previousY) {
      x -= 1;
      y -= 1;
      reversed.push({ op: 'eq', ai: aLo + x, bi: bLo + y });
    }
    // ... then the single edit that started this round.
    if (x > previousX) {
      x -= 1;
      reversed.push({ op: 'del', ai: aLo + x, bi: bLo + y });
    } else {
      y -= 1;
      reversed.push({ op: 'ins', ai: aLo + x, bi: bLo + y });
    }
  }
  // Whatever is left on the first diagonal is a common prefix.
  while (x > 0 && y > 0) {
    x -= 1;
    y -= 1;
    reversed.push({ op: 'eq', ai: aLo + x, bi: bLo + y });
  }

  reversed.reverse();
  return reversed;
}

/** Pair the two line lists into side-by-side rows (change blocks aligned). */
function buildRows(a: string[], b: string[]): DiffRow[] {
  const ops = diffArrays(a, b);
  const rows: DiffRow[] = [];
  let k = 0;

  while (k < ops.length) {
    const op = ops[k];
    if (op.op === 'eq') {
      rows.push({
        leftNo: op.ai + 1,
        rightNo: op.bi + 1,
        leftText: a[op.ai],
        rightText: b[op.bi],
        changed: false,
      });
      k++;
      continue;
    }

    // Gather one change block (a run of deletions and/or insertions) ...
    const dels: number[] = [];
    const inss: number[] = [];
    while (k < ops.length && ops[k].op !== 'eq') {
      if (ops[k].op === 'del') dels.push(ops[k].ai);
      else inss.push(ops[k].bi);
      k++;
    }

    // ... and pair up its lines so the change reads row by row.
    const count = Math.max(dels.length, inss.length);
    for (let x = 0; x < count; x++) {
      const d = x < dels.length ? dels[x] : null;
      const s = x < inss.length ? inss[x] : null;
      rows.push({
        leftNo: d === null ? null : d + 1,
        rightNo: s === null ? null : s + 1,
        leftText: d === null ? null : a[d],
        rightText: s === null ? null : b[s],
        changed: true,
      });
    }
  }

  return rows;
}

/** Word-level diff of one changed line pair, as two highlighted token lists. */
function wordDiffParts(left: string, right: string): { left: TokenPart[]; right: TokenPart[] } {
  const a = tokenize(left);
  const b = tokenize(right);
  const ops = diffArrays(a, b);
  const leftParts: TokenPart[] = [];
  const rightParts: TokenPart[] = [];

  for (const op of ops) {
    if (op.op === 'eq') {
      leftParts.push({ text: a[op.ai], changed: false });
      rightParts.push({ text: b[op.bi], changed: false });
    } else if (op.op === 'del') {
      leftParts.push({ text: a[op.ai], changed: true });
    } else {
      rightParts.push({ text: b[op.bi], changed: true });
    }
  }

  return { left: leftParts, right: rightParts };
}

function makeHeader(label: string, sideClass: string): HTMLElement {
  const header = document.createElement('div');
  header.className = 'diff-header ' + sideClass;
  header.textContent = label;
  return header;
}

function appendTokens(host: HTMLElement, parts: TokenPart[], tokenClass: string): void {
  for (const part of parts) {
    if (!part.changed) {
      host.appendChild(document.createTextNode(part.text));
      continue;
    }
    const span = document.createElement('span');
    span.className = tokenClass;
    span.textContent = part.text;
    host.appendChild(span);
  }
}

function makeCell(side: 'origin' | 'new', row: DiffRow, wordDiff: boolean): HTMLElement {
  const isLeft = side === 'origin';
  const cell = document.createElement('div');
  cell.className = 'diff-line ' + (isLeft ? 'diff-origin' : 'diff-new');

  const text = isLeft ? row.leftText : row.rightText;
  const lineNo = isLeft ? row.leftNo : row.rightNo;

  if (text === null) {
    cell.classList.add('diff-empty');
  } else if (row.changed) {
    cell.classList.add(isLeft ? 'diff-line-removed' : 'diff-line-added');
  }

  const gutter = document.createElement('span');
  gutter.className = 'diff-gutter';
  gutter.textContent = lineNo === null ? '' : String(lineNo);
  cell.appendChild(gutter);

  const body = document.createElement('span');
  body.className = 'diff-text';

  if (text === null) {
    body.textContent = '';
  } else if (row.changed && wordDiff && row.leftText !== null && row.rightText !== null) {
    const parts = wordDiffParts(row.leftText, row.rightText);
    appendTokens(
      body,
      isLeft ? parts.left : parts.right,
      isLeft ? 'diff-token-removed' : 'diff-token-added'
    );
  } else {
    body.textContent = text;
  }

  cell.appendChild(body);
  return cell;
}

/**
 * One collapsed-context marker, spanning BOTH grid columns.
 *
 * It stands where the view skipped unchanged lines, so a reader can tell a
 * change near the top or bottom of a file apart from a change that simply
 * starts there. Built with textContent like every other node in this module.
 */
function makeElision(label: string): HTMLElement {
  const el = document.createElement('div');
  el.className = 'diff-elision';
  el.textContent = label;
  return el;
}

/**
 * Render `origin` (text before the change) on the LEFT and `updated` (text
 * after the change) on the RIGHT of `container`, highlighting every differing
 * line and every differing word. The container is emptied first, so it can be
 * the freshly created .message-body of a chat message.
 *
 * By DEFAULT only CONTEXT_LINES unchanged rows are rendered on either side of
 * the change: everything further away collapses into a .diff-elision marker, so
 * a one-line edit in a 3000-line file stays readable. The summary underneath
 * still counts the WHOLE edit, because the statistics are gathered before the
 * window is cut.
 *
 * `options.wholeFile` shows EVERY row instead, with no elision: that is what a
 * diff OF a file (the git view's whole-file diff) asks for, where the point is
 * the file itself rather than the few lines around one change.
 */
export function renderDiffInto(
  container: HTMLElement,
  origin: string,
  updated: string,
  filePath?: string,
  options?: { wholeFile?: boolean }
): void {
  const wholeFile = options?.wholeFile === true;
  container.textContent = '';

  // The file this diff belongs to, shown ABOVE the grid so the reader knows
  // which path was edited without parsing the message text. `path` is optional
  // (a main process from before that attribute simply does not send it), so the
  // label is skipped rather than rendered empty. Written through textContent
  // only: a path is file-system data and must never be parsed as markup. The
  // full value doubles as the tooltip, because long paths are ellipsised.
  if (typeof filePath === 'string' && filePath.trim() !== '') {
    const pathEl = document.createElement('div');
    pathEl.className = 'diff-path';
    pathEl.textContent = filePath;
    pathEl.title = filePath;
    container.appendChild(pathEl);
  }

  const before = splitLines(origin || '');
  const after = splitLines(updated || '');
  const rows = buildRows(before, after);
  const wordDiff = before.length <= WORD_DIFF_MAX_LINES && after.length <= WORD_DIFF_MAX_LINES;

  const grid = document.createElement('div');
  grid.className = 'diff-grid';
  grid.appendChild(makeHeader('Original', 'diff-origin'));
  grid.appendChild(makeHeader('New', 'diff-new'));

  // Pass 1: count the WHOLE edit, so the summary stays exact however little of
  // the file is rendered below. firstChanged/lastChanged bracket the change so
  // pass 2 knows which window of rows is worth showing.
  let removed = 0;
  let added = 0;
  let firstChanged = -1;
  let lastChanged = -1;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.changed) continue;
    if (row.leftText !== null) removed++;
    if (row.rightText !== null) added++;
    if (firstChanged === -1) firstChanged = i;
    lastChanged = i;
  }

  // The rendered window: 10 unchanged rows above the first change and 10 below
  // the last one. With no change at all there is nothing to surround, so the
  // head of the file is shown instead of the entire (identical) text.
  // wholeFile renders the ENTIRE file; otherwise the window is CONTEXT_LINES
  // unchanged rows around the change. With no change at all the default shows
  // the head of the file, because an identical pair has nothing to surround.
  const windowStart = wholeFile
    ? 0
    : firstChanged === -1
      ? 0
      : Math.max(0, firstChanged - CONTEXT_LINES);
  const windowEnd = wholeFile
    ? rows.length - 1
    : firstChanged === -1
      ? Math.min(rows.length - 1, CONTEXT_LINES)
      : Math.min(rows.length - 1, lastChanged + CONTEXT_LINES);

  const rowsAbove = windowStart;
  if (rowsAbove > 0) {
    grid.appendChild(
      makeElision(
        '\u22ee ' + rowsAbove + (rowsAbove === 1 ? ' line' : ' lines') + ' above'
      )
    );
  }

  // Pass 2: only the window is rendered.
  for (let i = windowStart; i <= windowEnd; i++) {
    const row = rows[i];
    grid.appendChild(makeCell('origin', row, wordDiff));
    grid.appendChild(makeCell('new', row, wordDiff));
  }

  const rowsBelow = rows.length - 1 - windowEnd;
  if (rowsBelow > 0) {
    grid.appendChild(
      makeElision(
        '\u22ee ' + rowsBelow + (rowsBelow === 1 ? ' line' : ' lines') + ' below'
      )
    );
  }

  container.appendChild(grid);

  const summary = document.createElement('div');
  summary.className = 'diff-summary';
  if (removed === 0 && added === 0) {
    summary.textContent = 'No textual differences.';
  } else {
    const delStat = document.createElement('span');
    delStat.className = 'diff-stat-removed';
    delStat.textContent = '-' + removed + (removed === 1 ? ' line' : ' lines');
    const addStat = document.createElement('span');
    addStat.className = 'diff-stat-added';
    addStat.textContent = '+' + added + (added === 1 ? ' line' : ' lines');
    summary.appendChild(delStat);
    summary.appendChild(document.createTextNode('   '));
    summary.appendChild(addStat);
  }
  container.appendChild(summary);
}
