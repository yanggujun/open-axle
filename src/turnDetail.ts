/**
 * turnDetail.ts - the 'turn detail' modal and the button that opens it.
 *
 * A turn is drawn TWICE in the app, clipped both times: an expanded row of the
 * Sessions list (sessionsTab.ts) previews its request and its 'md' messages, and
 * the session detail dialog (sessionDetail.ts) draws its request and every
 * message. Neither is the place to inspect a whole turn, because both clip the
 * text to keep the surrounding view readable.
 *
 * This module is that place. Hovering a turn reveals a small 'details' button in
 * its top-right corner - the same icon the session row uses for its own detail
 * dialog - and clicking it opens this dialog with the turn drawn WHOLE: no
 * clipping, no skipped field. The body is selectable, so any value (a long
 * request, a model response, a recorded protocol message, its misc json) can be
 * highlighted and copied out.
 *
 * Both hosts share the button, so they share this file: attachTurnDetailButton
 * appends it to whichever turn element is handed to it, and turnDetail.css
 * reveals it on hover for both of their turn classes. A host that is itself a
 * dialog (sessionDetail.ts) passes onBeforeOpen, which it uses to close itself
 * first: only ONE modal is ever on screen.
 *
 * The turn is passed in MEMORY rather than re-read by id: the caller already
 * holds the whole object, so there is nothing to fetch and nothing to fail.
 *
 * Searching: the header carries the same search box the session dialog has,
 * focused with Ctrl+F. It highlights every match inside the rendered text
 * (never inside the chrome), reports 'n/total' and steps through the matches
 * with Enter, the arrow buttons or Shift+Enter, scrolling the active one into
 * view.
 *
 * Navigating: the header's up/down buttons step to the PREVIOUS and NEXT turn of
 * the ordered list the dialog was opened with - the turns the host drew, in
 * drawing order. Stepping re-opens the dialog on the neighbour, so only one
 * modal is ever on screen. Without such a list (or when the open turn is not in
 * it) both buttons are disabled.
 *
 * Presentation lives in src/turnDetail.css (.turn-detail-*).
 */

import './turnDetail.css';
import { hideHoverTip } from './hoverTip';
import { CHEVRON_DOWN_SVG, CHEVRON_UP_SVG } from './icons';
import type { StoredProtocol, StoredTurn } from './preload';
import type { TokenUsage } from './common/token';

/** One turn the header's up/down buttons can step to. */
export interface TurnDetailEntry {
  /** The turn to draw. */
  turn: StoredTurn;
  /** Id of the session the turn belongs to, shown as metadata. */
  sessionId?: string;
  /** Conversation the turn belongs to, shown as metadata. */
  cvsId?: string;
}

/** What the dialog needs to open. */
export interface TurnDetailOptions extends TurnDetailEntry {
  /**
   * Ordered turns the header's up/down buttons step through, in the order the
   * host drew them. When it is omitted (or the open turn is not in it) both
   * buttons are disabled, so the dialog still opens for a caller that has no
   * list to walk.
   */
  turns?: TurnDetailEntry[];
}

/** What {@link attachTurnDetailButton} needs. */
export interface TurnDetailButtonOptions extends TurnDetailOptions {
  /**
   * Called right before the dialog opens, so a host that is itself a dialog can
   * close itself first. Only one modal is ever on screen.
   */
  onBeforeOpen?: () => void;
}

/** The overlay currently open, if any, so a second open replaces it. */
let openOverlay: HTMLElement | null = null;
/** Key handler registered by the open dialog, removed when it closes. */
let openKeyHandler: ((event: KeyboardEvent) => void) | null = null;
/** Restores the focus that was taken when the dialog opened. */
let openRestoreFocus: (() => void) | null = null;

/**
 * Build the 'details' icon: a page with text lines in it.
 *
 * Identical to the session row's detail icon (sessionsTab.ts), so the same
 * affordance always looks the same. Drawn with the DOM api and stroked with
 * `currentColor`, so it follows the button's own colour.
 */
export function buildDetailIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('width', '20');
  icon.setAttribute('height', '20');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');

  // The page outline.
  const page = document.createElementNS(ns, 'path');
  page.setAttribute('d', 'M4 1.5h5L12.5 5v9.5h-8.5z');
  page.setAttribute('fill', 'none');
  page.setAttribute('stroke', 'currentColor');
  page.setAttribute('stroke-width', '1.3');
  page.setAttribute('stroke-linejoin', 'round');
  icon.appendChild(page);

  // Three text lines, so it reads as a document rather than an empty box.
  for (const y of [6.5, 8.5, 10.5]) {
    const line = document.createElementNS(ns, 'path');
    line.setAttribute('d', `M5.8 ${y}h5`);
    line.setAttribute('fill', 'none');
    line.setAttribute('stroke', 'currentColor');
    line.setAttribute('stroke-width', '1.1');
    line.setAttribute('stroke-linecap', 'round');
    icon.appendChild(line);
  }

  return icon;
}

/** Close the open dialog, if any, and release its key handler. */
export function closeTurnDetail(): void {
  // A hover panel anchored to a turn would outlive the dialog, so it is
  // released first, while its anchor still sits in the document.
  hideHoverTip();
  if (openKeyHandler) {
    document.removeEventListener('keydown', openKeyHandler, true);
    openKeyHandler = null;
  }
  if (openOverlay) {
    openOverlay.remove();
    openOverlay = null;
  }
  if (openRestoreFocus) {
    const restore = openRestoreFocus;
    openRestoreFocus = null;
    restore();
  }
}

/**
 * Append the 'details' button to a turn element and wire it up.
 *
 * The button is hidden by CSS until the turn is hovered (or the button itself
 * is focused), so the turn stays calm; turnDetail.css also gives the turn
 * `position: relative`, which is what pins the button to its top-right corner.
 * A click on the button never reaches the turn, so a future row-level handler
 * cannot fire as well.
 */
export function attachTurnDetailButton(target: HTMLElement, options: TurnDetailButtonOptions): void {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'turn-detail-btn';
  button.title = 'Open turn details';
  button.setAttribute('aria-label', 'Open turn details');
  button.appendChild(buildDetailIcon());

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    if (options.onBeforeOpen) {
      options.onBeforeOpen();
    }
    // The panel describing this turn would otherwise float over the new dialog.
    hideHoverTip();
    openTurnDetail({
      turn: options.turn,
      sessionId: options.sessionId,
      cvsId: options.cvsId,
      turns: options.turns,
    });
  });

  target.appendChild(button);
}

/**
 * Open the detail dialog of one turn.
 *
 * The turn is already in memory, so the dialog is filled immediately - there is
 * no read to wait for and no failure to report. Escape, the close button and a
 * click on the backdrop all dismiss it, and closing puts the focus back where
 * it was instead of dropping the user at the top of the document.
 */
export function openTurnDetail(options: TurnDetailOptions): void {
  // One dialog at a time: the previous one owns a document-level key handler.
  closeTurnDetail();

  const { turn, sessionId, cvsId, turns } = options;

  const previousFocus = document.activeElement;
  openRestoreFocus = () => {
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
      previousFocus.focus();
    }
  };

  const overlay = document.createElement('div');
  overlay.className = 'turn-detail-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'turn-detail-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', `Turn ${turn.msgId} details`);
  overlay.appendChild(dialog);

  // ---------------------------------------------------------------- header
  const header = document.createElement('div');
  header.className = 'turn-detail-header';

  const titles = document.createElement('div');
  titles.className = 'turn-detail-titles';

  const title = document.createElement('div');
  title.className = 'turn-detail-title';
  title.textContent = 'Turn detail';

  const subtitle = document.createElement('div');
  subtitle.className = 'turn-detail-subtitle';
  subtitle.textContent = turn.msgId || '(no message id)';
  subtitle.title = turn.msgId;

  titles.appendChild(title);
  titles.appendChild(subtitle);
  header.appendChild(titles);

  // ------------------------------------------------------- turn steppers
  // The up/down buttons step through the ORDERED list the dialog was opened
  // from - the turns the host drew, in drawing order - so 'up' walks towards
  // the previous turn and 'down' towards the next one. The list is optional:
  // without it, or when the open turn is not in it, both buttons stay disabled
  // and the dialog behaves exactly as before.
  const turnList = turns ?? [];
  let currentIndex = turnList.findIndex((entry) => entry.turn === turn);
  if (currentIndex < 0 && turn.msgId && turn.msgId.length > 0) {
    currentIndex = turnList.findIndex((entry) => entry.turn.msgId === turn.msgId);
  }

  // Re-open the dialog on a neighbouring turn. Opening replaces the current
  // dialog (openTurnDetail closes it first), so only one modal is on screen;
  // the same ordered list travels along, which keeps stepping working.
  const stepTo = (index: number): void => {
    const entry = turnList[index];
    if (!entry) {
      return;
    }
    openTurnDetail({
      turn: entry.turn,
      sessionId: entry.sessionId,
      cvsId: entry.cvsId,
      turns: turnList,
    });
  };

  const prevTurnBtn = document.createElement('button');
  prevTurnBtn.type = 'button';
  prevTurnBtn.className = 'turn-detail-nav-btn';
  prevTurnBtn.title = 'Previous turn';
  prevTurnBtn.setAttribute('aria-label', 'Previous turn');
  prevTurnBtn.innerHTML = CHEVRON_UP_SVG;
  prevTurnBtn.disabled = currentIndex <= 0;
  prevTurnBtn.addEventListener('click', () => stepTo(currentIndex - 1));

  const nextTurnBtn = document.createElement('button');
  nextTurnBtn.type = 'button';
  nextTurnBtn.className = 'turn-detail-nav-btn';
  nextTurnBtn.title = 'Next turn';
  nextTurnBtn.setAttribute('aria-label', 'Next turn');
  nextTurnBtn.innerHTML = CHEVRON_DOWN_SVG;
  nextTurnBtn.disabled = currentIndex < 0 || currentIndex >= turnList.length - 1;
  nextTurnBtn.addEventListener('click', () => stepTo(currentIndex + 1));

  // ---------------------------------------------------------------- search
  // Same layout as the session detail header: the MATCH steppers sit in their
  // own group LEFT of the box, and the TURN steppers sit INSIDE the box, after
  // the input and its counter.
  const searchNavWrap = document.createElement('div');
  searchNavWrap.className = 'turn-detail-nav';

  const searchWrap = document.createElement('div');
  searchWrap.className = 'turn-detail-search';

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'turn-detail-search-input';
  searchInput.placeholder = 'Search (Ctrl+F)';
  searchInput.setAttribute('aria-label', 'Search the turn detail');

  const searchCount = document.createElement('span');
  searchCount.className = 'turn-detail-search-count';
  searchCount.textContent = '';

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'turn-detail-search-btn';
  prevBtn.title = 'Previous match (Shift+Enter)';
  prevBtn.setAttribute('aria-label', 'Previous match');
  prevBtn.textContent = '\u25B2';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'turn-detail-search-btn';
  nextBtn.title = 'Next match (Enter)';
  nextBtn.setAttribute('aria-label', 'Next match');
  nextBtn.textContent = '\u25BC';

  // Match arrows LEFT of the box, in their own group.
  searchNavWrap.appendChild(prevBtn);
  searchNavWrap.appendChild(nextBtn);
  header.appendChild(searchNavWrap);

  // The box and its counter, followed by the TURN arrows.
  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(searchCount);
  searchWrap.appendChild(prevTurnBtn);
  searchWrap.appendChild(nextTurnBtn);
  header.appendChild(searchWrap);

  // ---------------------------------------------------------------- close
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'turn-detail-close';
  closeBtn.title = 'Close (Escape)';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '\u00D7';
  header.appendChild(closeBtn);

  dialog.appendChild(header);

  // ------------------------------------------------------------------ body
  const body = document.createElement('div');
  body.className = 'turn-detail-body';
  dialog.appendChild(body);

  // Every searchable text block, with its ORIGINAL text, so a new query is
  // applied over the untouched text instead of stacking marks on marks. The
  // renderer registers each block as it draws it.
  const blocks: { el: HTMLElement; text: string }[] = [];
  renderTurn(body, turn, sessionId, cvsId, blocks);

  // ------------------------------------------------------------ search state
  let marks: HTMLElement[] = [];
  let markIndex = -1;

  const updateCount = (): void => {
    if (marks.length === 0) {
      searchCount.textContent = searchInput.value.length > 0 ? '0/0' : '';
      return;
    }
    searchCount.textContent = `${markIndex + 1}/${marks.length}`;
  };

  /** Move the 'current' marker to marks[markIndex] and scroll it into view. */
  const focusCurrent = (): void => {
    for (const mark of marks) {
      mark.classList.remove('turn-detail-mark-current');
    }
    if (markIndex < 0 || markIndex >= marks.length) {
      return;
    }
    const mark = marks[markIndex];
    mark.classList.add('turn-detail-mark-current');
    mark.scrollIntoView({ block: 'center' });
  };

  /** Rebuild every block's text with the matches of `query` highlighted. */
  const applySearch = (query: string): void => {
    // Put the plain text back first, so no stale mark survives the new query.
    for (const block of blocks) {
      block.el.textContent = block.text;
    }
    marks = [];
    markIndex = -1;

    const needle = query.trim().toLowerCase();
    if (needle.length > 0) {
      for (const block of blocks) {
        const haystack = block.text.toLowerCase();
        let from = 0;
        let at = haystack.indexOf(needle, from);
        if (at === -1) {
          continue;
        }

        const frag = document.createDocumentFragment();
        while (at !== -1) {
          if (at > from) {
            frag.appendChild(document.createTextNode(block.text.slice(from, at)));
          }
          const mark = document.createElement('mark');
          mark.className = 'turn-detail-mark';
          mark.textContent = block.text.slice(at, at + needle.length);
          frag.appendChild(mark);
          marks.push(mark);
          from = at + needle.length;
          at = haystack.indexOf(needle, from);
        }
        frag.appendChild(document.createTextNode(block.text.slice(from)));
        block.el.textContent = '';
        block.el.appendChild(frag);
      }
    }

    if (marks.length > 0) {
      markIndex = 0;
      focusCurrent();
    }
    updateCount();
  };

  /** Step through the matches, wrapping around at both ends. */
  const stepSearch = (delta: number): void => {
    if (marks.length === 0) {
      return;
    }
    markIndex = (markIndex + delta + marks.length) % marks.length;
    focusCurrent();
    updateCount();
  };

  searchInput.addEventListener('input', () => applySearch(searchInput.value));
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      stepSearch(event.shiftKey ? -1 : 1);
    }
  });
  prevBtn.addEventListener('click', () => stepSearch(-1));
  nextBtn.addEventListener('click', () => stepSearch(1));

  // ------------------------------------------------------------ dismissal
  closeBtn.addEventListener('click', () => closeTurnDetail());

  // A click on the BACKDROP closes; a click inside the dialog does not, which
  // is what keeps a text selection from dismissing the dialog under the mouse.
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) {
      closeTurnDetail();
    }
  });

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeTurnDetail();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    }
  };
  document.addEventListener('keydown', onKeyDown, true);
  openKeyHandler = onKeyDown;

  document.body.appendChild(overlay);
  openOverlay = overlay;
  closeBtn.focus();
}

/**
 * Draw the whole turn into `body`: metadata, request, response, then every
 * recorded message. Nothing is clipped - a long text scrolls inside its own
 * block, and a payload that may be a whole file is disclosed on demand.
 *
 * `blocks` receives every drawn text element with its text, which is what the
 * header search re-renders with highlights.
 */
function renderTurn(
  body: HTMLElement,
  turn: StoredTurn,
  sessionId: string | undefined,
  cvsId: string | undefined,
  blocks: { el: HTMLElement; text: string }[]
): void {
  // ------------------------------------------------------------- meta
  const meta = buildSection('Turn');
  meta.appendChild(buildMetaRow('message id', turn.msgId || '(none)'));
  meta.appendChild(buildMetaRow('session id', sessionId ?? '(unknown)'));
  meta.appendChild(buildMetaRow('conversation', cvsId ?? '(unknown)'));
  meta.appendChild(buildMetaRow('messages', String(turn.messages ? turn.messages.length : 0)));
  body.appendChild(meta);

  // ---------------------------------------------------------- request
  const request = buildSection('Request');
  const requestFrom = turn.request ? turn.request.from : '';
  request.appendChild(buildMetaRow('from', requestFrom && requestFrom.length > 0 ? requestFrom : '(unknown)'));

  const requestText = turn.request ? turn.request.content : '';
  request.appendChild(buildTextBlock('content', requestText, 'request', blocks));

  // Attachments are carried by the STORED turn, but the renderer-side mirror
  // narrows the request to its content and origin, so they are read from the
  // raw object instead of the declared type.
  for (const attachment of readAttachments(turn)) {
    const block = buildTextBlock(
      `attachment (${attachment.format || 'unknown format'})`,
      attachment.content,
      'request',
      blocks
    );
    request.appendChild(block);
  }
  body.appendChild(request);

  // --------------------------------------------------------- response
  const response = buildSection('Response');
  const responseHalf = turn.response;
  response.appendChild(buildMetaRow('resp id', responseHalf && responseHalf.respId ? responseHalf.respId : '(none)'));
  response.appendChild(buildTextBlock('content', responseHalf ? responseHalf.content : '', 'response', blocks));

  const binary = responseHalf ? responseHalf.binary : null;
  if (binary) {
    response.appendChild(buildMetaRow('binary type', binary.type || '(unknown)'));
    response.appendChild(buildMetaRow('binary size', `${binary.content ? binary.content.length : 0} chars`));
    response.appendChild(buildPayload('binary content', binary.content));
  }
  body.appendChild(response);

  // --------------------------------------------------------- messages
  const messages = turn.messages ?? [];
  const messageSection = buildSection(`Messages (${messages.length})`);
  if (messages.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'turn-detail-empty';
    empty.textContent = 'This turn recorded no message.';
    messageSection.appendChild(empty);
  } else {
    messages.forEach((protocol, index) => {
      messageSection.appendChild(buildMessage(protocol, index, blocks));
    });
  }
  body.appendChild(messageSection);

  // ------------------------------------------------------ token usage
  // LAST on purpose: the figures are a summary of the turn, so they sit at
  // the end of the dialog after everything that was exchanged.
  body.appendChild(buildUsageSection(turn));
}

/**
 * Read the token usage of a turn, or null when the turn carries none.
 *
 * The value is read DEFENSIVELY from the raw stored object: turns written
 * before usage was tracked have no `usage` field at all (and a malformed one
 * must not break the dialog), while a partial value is normalized so every
 * field is a finite number. A usage whose every counter is zero is treated as
 * absent - it records nothing worth showing.
 */
function readUsage(turn: StoredTurn): TokenUsage | null {
  const raw = turn.response as unknown as Record<string, unknown> | undefined;
  if (!raw) {
    return null;
  }
  const usage = raw['usage'];
  if (usage === null || typeof usage !== 'object') {
    return null;
  }
  const record = usage as Record<string, unknown>;
  const num = (key: string): number => {
    const value = record[key];
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  };
  const promptTokens = num('promptTokens');
  const completionTokens = num('completionTokens');
  const totalTokens = num('totalTokens') || promptTokens + completionTokens;
  const cachedPromptTokens = num('cachedPromptTokens');
  const uncachedPromptTokens =
    num('uncachedPromptTokens') || Math.max(0, promptTokens - cachedPromptTokens);
  const reasoningTokens = num('reasoningTokens');
  const percent =
    promptTokens > 0 ? Math.round((cachedPromptTokens / promptTokens) * 10000) / 100 : 0;
  if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) {
    return null;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedPromptTokens,
    uncachedPromptTokens,
    cacheHitPercent: Math.min(100, Math.max(0, percent)),
    reasoningTokens,
  };
}

/** Format a token count with thousands separators. */
function formatTokenCount(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '0';
  }
  return Math.round(value).toLocaleString();
}

/**
 * Build the 'Token usage' section of a turn.
 *
 * The cache split is only drawn when the API reported cached tokens - a model
 * without prompt caching reports zeros there and 'cached 0 (0%)' would just be
 * noise. Reasoning tokens follow the same rule. A turn with no usage at all
 * says so instead of showing an empty table.
 */
function buildUsageSection(turn: StoredTurn): HTMLElement {
  const section = buildSection('Token usage');
  const usage = readUsage(turn);
  if (!usage) {
    const empty = document.createElement('div');
    empty.className = 'turn-detail-empty';
    empty.textContent = 'This turn recorded no token usage.';
    section.appendChild(empty);
    return section;
  }

  const table = document.createElement('div');
  table.className = 'turn-detail-usage';

  const row = (label: string, value: string): HTMLElement => {
    const line = document.createElement('div');
    line.className = 'turn-detail-usage-row';

    const name = document.createElement('span');
    name.className = 'turn-detail-usage-key';
    name.textContent = label;

    const amount = document.createElement('span');
    amount.className = 'turn-detail-usage-value';
    amount.textContent = value;

    line.appendChild(name);
    line.appendChild(amount);
    return line;
  };

  table.appendChild(row('Input (prompt)', formatTokenCount(usage.promptTokens)));
  if (usage.cachedPromptTokens > 0 || usage.cacheHitPercent > 0) {
    table.appendChild(
      row(
        'Cached input',
        `${formatTokenCount(usage.cachedPromptTokens)} (${usage.cacheHitPercent}%)`
      )
    );
    table.appendChild(row('Uncached input', formatTokenCount(usage.uncachedPromptTokens)));
  }
  table.appendChild(row('Output (completion)', formatTokenCount(usage.completionTokens)));
  if (usage.reasoningTokens > 0) {
    table.appendChild(row('of which reasoning', formatTokenCount(usage.reasoningTokens)));
  }
  const totalLine = row('Total', formatTokenCount(usage.totalTokens));
  totalLine.classList.add('turn-detail-usage-row-total');
  table.appendChild(totalLine);

  section.appendChild(table);
  return section;
}

/** One titled section of the dialog. */
function buildSection(title: string): HTMLElement {
  const section = document.createElement('div');
  section.className = 'turn-detail-section';

  const heading = document.createElement('div');
  heading.className = 'turn-detail-section-title';
  heading.textContent = title;

  section.appendChild(heading);
  return section;
}

/** One 'name: value' line of metadata. */
function buildMetaRow(key: string, value: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'turn-detail-meta';

  const name = document.createElement('span');
  name.className = 'turn-detail-meta-key';
  name.textContent = key;

  const text = document.createElement('span');
  text.className = 'turn-detail-meta-value';
  text.textContent = value;

  row.appendChild(name);
  row.appendChild(text);
  return row;
}

/**
 * One labelled text block, drawn WHOLE.
 *
 * The text is written with textContent, never innerHTML, so a payload holding
 * '<' or '&' is shown verbatim instead of being parsed as markup; an empty text
 * says so rather than leaving an unexplained empty box. The value element is
 * registered in `blocks` so the header search can highlight it.
 */
function buildTextBlock(
  label: string,
  text: string,
  kind: 'request' | 'response' | 'message',
  blocks: { el: HTMLElement; text: string }[]
): HTMLElement {
  const block = document.createElement('div');
  block.className = `turn-detail-block turn-detail-block-${kind}`;

  const tag = document.createElement('div');
  tag.className = 'turn-detail-block-label';
  tag.textContent = label;

  const value = document.createElement('div');
  value.className = 'turn-detail-text';
  value.textContent = text.length > 0 ? text : '(empty)';

  block.appendChild(tag);
  block.appendChild(value);

  blocks.push({ el: value, text: value.textContent ?? '' });
  return block;
}

/**
 * One payload behind a <details> disclosure.
 *
 * A binary sidecar or a misc blob can be an entire file, so it is only inserted
 * into the DOM once the user asks for it - nothing is truncated, but opening
 * the dialog never stamps megabytes into the page either.
 */
function buildPayload(label: string, text: string): HTMLElement {
  const details = document.createElement('details');
  details.className = 'turn-detail-payload';

  const summary = document.createElement('summary');
  summary.className = 'turn-detail-payload-summary';
  summary.textContent = `${label} (${text ? text.length : 0} chars)`;
  details.appendChild(summary);

  const pre = document.createElement('pre');
  pre.className = 'turn-detail-json';
  details.addEventListener('toggle', () => {
    // Filled on first open, so the payload costs nothing until it is asked for.
    if (details.open && pre.textContent === '') {
      pre.textContent = text.length > 0 ? text : '(empty)';
    }
  });
  details.appendChild(pre);

  return details;
}

/**
 * Whether a message's misc value carries anything worth drawing.
 *
 * An empty object ('{}'), an empty array, an empty string, null and undefined
 * all record nothing to read, so the misc payload is skipped for them instead
 * of opening a disclosure around an empty box. Any other value is content.
 */
function hasMiscContent(misc: unknown): boolean {
  if (misc === null || misc === undefined) {
    return false;
  }
  if (typeof misc === 'string') {
    return misc.trim().length > 0;
  }
  if (Array.isArray(misc)) {
    return misc.length > 0;
  }
  if (typeof misc === 'object') {
    return Object.keys(misc as Record<string, unknown>).length > 0;
  }
  return true;
}

/** One recorded protocol message, with every field it carries. */
function buildMessage(
  protocol: StoredProtocol,
  index: number,
  blocks: { el: HTMLElement; text: string }[]
): HTMLElement {
  const item = document.createElement('div');
  item.className = 'turn-detail-message';

  const head = document.createElement('div');
  head.className = 'turn-detail-message-head';
  const parts: string[] = [`#${index + 1}`];
  if (protocol.id) {
    parts.push(`id ${protocol.id}`);
  }
  if (protocol.format) {
    parts.push(protocol.format);
  }
  if (protocol.signal) {
    parts.push(`signal ${protocol.signal}`);
  }
  head.textContent = parts.join(' \u00B7 ');
  item.appendChild(head);

  if (typeof protocol.message === 'string' && protocol.message.length > 0) {
    item.appendChild(buildTextBlock('message', protocol.message, 'message', blocks));
  }
  if (typeof protocol.content === 'string' && protocol.content.length > 0) {
    item.appendChild(buildTextBlock('content', protocol.content, 'message', blocks));
  }

  // An empty misc object records nothing to read, so it is skipped whole
  // instead of opening a disclosure around an empty box.
  if (hasMiscContent(protocol.misc)) {
    let json: string;
    try {
      json = JSON.stringify(protocol.misc, null, 2);
    } catch {
      json = String(protocol.misc);
    }
    item.appendChild(buildPayload('misc', json));
  }

  if (protocol.message === undefined && protocol.content === undefined && !hasMiscContent(protocol.misc)) {
    const empty = document.createElement('div');
    empty.className = 'turn-detail-empty';
    empty.textContent = 'This message carries no text.';
    item.appendChild(empty);
  }

  return item;
}

/** One attachment as recorded with the request. */
interface StoredAttachment {
  format: string;
  content: string;
}

/**
 * Read the attachments of a turn's request from the RAW stored object.
 *
 * The declared request type only names its content and origin, while the stored
 * JSON also carries the attachments the turn was sent with. They are read
 * defensively, so a missing, null or malformed field simply means 'none'
 * instead of breaking the dialog.
 */
function readAttachments(turn: StoredTurn): StoredAttachment[] {
  const raw = turn.request as unknown as Record<string, unknown> | undefined;
  if (!raw) {
    return [];
  }
  const list = raw['attachments'];
  if (!Array.isArray(list)) {
    return [];
  }

  const result: StoredAttachment[] = [];
  for (const entry of list) {
    if (entry === null || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const format = typeof record['format'] === 'string' ? (record['format'] as string) : '';
    const content = typeof record['content'] === 'string' ? (record['content'] as string) : '';
    result.push({ format: format, content: content });
  }
  return result;
}
