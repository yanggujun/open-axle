/**
 * hoverTip.ts - the one hover panel behind the app's tooltips.
 *
 * Two places reveal a panel on hover: an 'exec_action' bubble in the chat log
 * shows the whole command (renderer.ts, attachExecActionTooltip) and a stored
 * session turn shows the response action json (sessionsTab.ts,
 * attachTurnTooltip). Both must LOOK and BEHAVE the same, so the panel lives
 * here instead of being written twice: ONE element on document.body, filled
 * with key/value rows and positioned with viewport coordinates.
 *
 * Why a body-level panel: both hosts scroll (`.chat-log` and `.sessions-list`
 * use `overflow-y: auto`), which would CLIP a panel anchored inside a row - and
 * the rows that most need the panel sit at the very bottom edge of that scroll
 * box. Viewport coordinates sidestep the clipping entirely.
 *
 * Hover intent: the panel is INTERACTIVE while shown (`pointer-events: auto`,
 * `user-select: text`), so the pointer can travel onto it to read, highlight
 * and copy what it says. Leaving the target only SCHEDULES a hide and entering
 * the panel CANCELS it, which is what makes that trip possible. A live
 * selection inside the panel keeps it on screen even after the pointer moves
 * away; Escape and a click outside dismiss it explicitly. Scrolling or
 * resizing only schedules a hide, because the panel is pinned to a coordinate
 * that may no longer describe the row underneath it.
 *
 * Every piece of text is written with textContent, never innerHTML, so a
 * command containing '<' or '&' can never be parsed as markup.
 */

/** One line of a hover panel: a quiet NAME and a bold VALUE. */
export interface HoverTipRow {
  /** Property name, drawn dim. Empty for a line that is all value. */
  key: string;
  /** Property value, drawn bold and bright. */
  value: string;
}

/** Hooks a host may register when it reveals the panel. */
export interface HoverTipOptions {
  /** Called right after the panel became visible for `target`. */
  onShow?: (target: HTMLElement) => void;
  /** Called once the panel has actually left the screen. */
  onHide?: () => void;
}

/**
 * How long the pointer may be off both the target and the panel before the
 * panel is hidden. Long enough to cross the gap between them, short enough
 * that moving away still feels immediate.
 */
const HIDE_DELAY_MS = 220;

/** Gap between the target and the panel, and the margin kept to the window. */
const TIP_GAP = 8;
const TIP_MARGIN = 8;

/** The single panel, created on first use. */
let panelEl: HTMLElement | null = null;

/** Pending delayed hide, so a re-entry can cancel it. */
let hideTimer: number | null = null;

/** Host hook of the panel currently on screen, if any. */
let activeOnHide: (() => void) | null = null;

/** Element the panel currently describes, if any. */
let activeTarget: HTMLElement | null = null;

/**
 * Create the panel on first use and wire its dismissal rules.
 *
 * The listeners are registered ONCE, with the panel, because they describe the
 * panel itself (it moved, it was dismissed) rather than any particular host.
 */
function ensurePanel(): HTMLElement {
  if (panelEl) {
    return panelEl;
  }

  const el = document.createElement('div');
  el.className = 'exec-action-tooltip';
  document.body.appendChild(el);

  // Entering the panel CANCELS a pending hide: the pointer is on its way to the
  // text it just revealed, so the panel has to stay put. Leaving it schedules
  // the hide again, so a panel nobody points at still goes away.
  el.addEventListener('mouseenter', cancelHoverTipHide);
  el.addEventListener('mouseleave', scheduleHoverTipHide);

  // The panel is pinned to a viewport coordinate, so once anything moves
  // underneath it the panel describes the wrong place. `capture: true` also
  // catches the host list scrolling its own content.
  window.addEventListener('scroll', onViewportChange, true);
  window.addEventListener('resize', onViewportChange);

  // Escape and a click OUTSIDE are the explicit ways out. A click INSIDE must
  // survive, as it is how a selection over the text is started.
  document.addEventListener('keydown', onDocumentKeyDown, true);
  document.addEventListener('mousedown', onDocumentMouseDown, true);

  panelEl = el;
  return el;
}

/** Whether `el` currently holds (part of) the window selection. */
function hasSelectionInside(el: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  return el.contains(selection.getRangeAt(0).commonAncestorContainer);
}

/** The host moved underneath the panel, so let it go. */
function onViewportChange(): void {
  if (!panelEl || !panelEl.classList.contains('visible')) {
    return;
  }
  scheduleHoverTipHide();
}

/** Escape drops the panel (and the selection it was being read through). */
function onDocumentKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') {
    return;
  }
  if (!panelEl || !panelEl.classList.contains('visible')) {
    return;
  }
  // Escape always wins, so it clears a selection that would otherwise keep the
  // panel alive through the selection rule.
  if (hasSelectionInside(panelEl)) {
    window.getSelection()?.removeAllRanges();
  }
  hideHoverTip();
}

/** A click anywhere but the panel dismisses it. */
function onDocumentMouseDown(event: MouseEvent): void {
  if (!panelEl || !panelEl.classList.contains('visible')) {
    return;
  }
  const target = event.target;
  if (target instanceof Node && panelEl.contains(target)) {
    return;
  }
  hideHoverTip();
}

/**
 * Fill the panel with one ROW per value.
 *
 * The NAME stays dim and regular while the VALUE is drawn bold and bright, so
 * the eye lands on the command itself - a single textContent dump could not be
 * styled at all. Every piece is still written with textContent.
 */
function fillHoverTip(el: HTMLElement, rows: HoverTipRow[]): void {
  el.textContent = '';
  for (const row of rows) {
    const line = document.createElement('div');
    line.className = 'exec-action-tip-row';

    if (row.key.length > 0) {
      const key = document.createElement('span');
      key.className = 'exec-action-tip-key';
      key.textContent = row.key;

      const value = document.createElement('span');
      value.className = 'exec-action-tip-value';
      value.textContent = row.value;

      line.appendChild(key);
      line.appendChild(document.createTextNode(' '));
      line.appendChild(value);
    } else {
      const value = document.createElement('span');
      value.className = 'exec-action-tip-value';
      value.textContent = row.value;
      line.appendChild(value);
    }

    el.appendChild(line);
  }
}

/**
 * Place the panel next to `target`, fully on screen and NEVER over it.
 *
 * The panel is measured AFTER the text and the `visible` class are in place, so
 * the box is not the empty (and transform-shifted) previous size.
 *
 * The side is chosen by ROOM, not by a fixed preference: the space below the
 * target and the space above it are both computed, and the roomier one wins,
 * with the space below kept as the tie-breaker because a panel dropping down
 * away from the pointer is what a tooltip is expected to do.
 *
 * That choice alone is not enough - a tall panel on the roomier side can still
 * be taller than the room it has, and simply clamping its TOP would slide it
 * back across the target. So the panel's height is capped to the room available
 * on the chosen side and it is re-measured, which makes it scroll inside itself
 * instead of ever overlapping. A maximum left over from a previous target is
 * cleared first, since the panel element is reused.
 */
function positionHoverTip(el: HTMLElement, target: HTMLElement): void {
  const rect = target.getBoundingClientRect();

  // Clear the cap of the previous target before measuring, so this one is not
  // placed using a height that was shrunk for somebody else.
  el.style.maxHeight = '';

  // Room available for the panel on each side, gap and margin excluded.
  const roomBelow = window.innerHeight - rect.bottom - TIP_GAP - TIP_MARGIN;
  const roomAbove = rect.top - TIP_GAP - TIP_MARGIN;
  const below = roomBelow >= roomAbove;
  const room = Math.max(0, below ? roomBelow : roomAbove);

  let tip = el.getBoundingClientRect();
  if (tip.height > room) {
    // Taller than the room it has: cap it and let it scroll inside itself, so
    // its box ends before the target starts instead of covering it.
    el.style.maxHeight = `${Math.round(room)}px`;
    tip = el.getBoundingClientRect();
  }

  // Place it flush against the chosen side, then keep it inside the window.
  let top = below ? rect.bottom + TIP_GAP : rect.top - TIP_GAP - tip.height;
  const highest = Math.max(TIP_MARGIN, window.innerHeight - tip.height - TIP_MARGIN);
  if (top > highest) {
    top = highest;
  }
  if (top < TIP_MARGIN) {
    top = TIP_MARGIN;
  }

  let left = rect.left;
  const maxLeft = window.innerWidth - tip.width - TIP_MARGIN;
  if (left > maxLeft) {
    left = maxLeft;
  }
  if (left < TIP_MARGIN) {
    left = TIP_MARGIN;
  }

  el.style.top = `${Math.round(top)}px`;
  el.style.left = `${Math.round(left)}px`;
}

/**
 * Show `rows` next to `target`.
 *
 * Showing again for another target first tells the previous host that its
 * panel is gone, so per-row decorations it added are restored instead of being
 * left behind on a row nobody is pointing at.
 */
export function showHoverTip(target: HTMLElement, rows: HoverTipRow[], options: HoverTipOptions = {}): void {
  cancelHoverTipHide();

  if (activeTarget !== null && activeTarget !== target && activeOnHide !== null) {
    const previous = activeOnHide;
    activeOnHide = null;
    activeTarget = null;
    previous();
  }

  const el = ensurePanel();
  fillHoverTip(el, rows);
  el.classList.add('visible');
  positionHoverTip(el, target);

  activeTarget = target;
  activeOnHide = options.onHide ?? null;
  if (options.onShow) {
    options.onShow(target);
  }
}

/** Schedule the hide, so the pointer can still reach the panel. */
export function scheduleHoverTipHide(): void {
  cancelHoverTipHide();
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    finishHoverTipHide(false);
  }, HIDE_DELAY_MS);
}

/** Cancel a scheduled hide (the pointer came back, or entered the panel). */
export function cancelHoverTipHide(): void {
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
}

/** Hide the panel now, whatever is selected inside it. */
export function hideHoverTip(): void {
  cancelHoverTipHide();
  finishHoverTipHide(true);
}

/**
 * Take the panel off the screen and notify its host.
 *
 * `force` is what Escape, a click outside and an explicit hide pass. Without
 * it a live selection inside the panel wins: the user highlighting the text is
 * exactly who the panel was opened for, so an incidental pointer move must not
 * take it away.
 */
function finishHoverTipHide(force: boolean): void {
  const el = panelEl;
  if (el && el.classList.contains('visible')) {
    if (!force && hasSelectionInside(el)) {
      return;
    }
    el.classList.remove('visible');
  }

  const onHide = activeOnHide;
  activeOnHide = null;
  activeTarget = null;
  if (onHide) {
    onHide();
  }
}

/**
 * Wire a target so its panel appears on hover or focus.
 *
 * `build` is called on every reveal, so the rows always describe the CURRENT
 * content of the target instead of a snapshot taken when it was rendered.
 */
export function attachHoverTip(target: HTMLElement, build: () => HoverTipRow[], options: HoverTipOptions = {}): void {
  const reveal = (): void => {
    const rows = build();
    if (rows.length === 0) {
      return;
    }
    showHoverTip(target, rows, options);
  };

  target.addEventListener('mouseenter', reveal);
  target.addEventListener('mouseleave', scheduleHoverTipHide);
  target.addEventListener('focusin', reveal);
  target.addEventListener('focusout', scheduleHoverTipHide);
}

/**
 * Rows from text shaped as one `name: value` per line.
 *
 * A line without a ': ' separator (a wrapped continuation of a multi-line
 * command) is treated entirely as a value.
 */
export function textTipRows(text: string): HoverTipRow[] {
  const rows: HoverTipRow[] = [];
  for (const line of text.split('\n')) {
    const sep = line.indexOf(': ');
    if (sep > 0) {
      rows.push({ key: line.slice(0, sep + 1), value: line.slice(sep + 2) });
    } else {
      rows.push({ key: '', value: line });
    }
  }
  return rows;
}

/** Clip `text` to `maxChars`, the ellipsis INSIDE the limit. */
export function clipTipText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 1)}\u2026`;
}

/** Render one value of an action json as tooltip text. */
function actionValueText(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value === undefined || value === null) {
    return '';
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * Rows from a stored action json.
 *
 * The top level keys become rows and every entry of `properties` becomes a row
 * named by its own `name`, so the parameters lead while `action` / `thinking`
 * stay above them - the same way an 'exec_action' command is flattened. A text
 * that is not JSON (a plain markdown reply, an error note) is shown line by
 * line instead, which keeps the panel useful rather than empty.
 *
 * `maxValueChars` clips every value (0 keeps them whole).
 */
export function actionTipRows(text: string, maxValueChars = 0): HoverTipRow[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return text.split('\n').map((line) => ({ key: '', value: clipTipText(line, maxValueChars) }));
  }

  if (data === null || typeof data !== 'object') {
    return [{ key: '', value: clipTipText(actionValueText(data), maxValueChars) }];
  }

  const record = data as Record<string, unknown>;
  const rows: HoverTipRow[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (key === 'properties') {
      continue;
    }
    rows.push({ key: `${key}:`, value: clipTipText(actionValueText(value), maxValueChars) });
  }

  const properties = record['properties'];
  if (Array.isArray(properties)) {
    for (const entry of properties) {
      if (entry === null || typeof entry !== 'object') {
        continue;
      }
      const property = entry as Record<string, unknown>;
      const name = property['name'];
      if (typeof name !== 'string') {
        continue;
      }
      rows.push({ key: `${name}:`, value: clipTipText(actionValueText(property['value']), maxValueChars) });
    }
  }

  if (rows.length === 0) {
    return [{ key: '', value: clipTipText(text, maxValueChars) }];
  }
  return rows;
}
