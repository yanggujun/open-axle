/**
 * sessionsTab.ts - the 'Sessions' tab for the RIGHT-side dock.
 *
 * Lists the sessions the ACTIVE model has stored on disk. The summaries come
 * from the main process through the window.axle.getAllSessions bridge, which
 * returns the AxleSession.getAll() listing: one entry per session id, newest
 * first, each carrying the session id, its ISO-8601 creation timestamp and a
 * short description (the first turn's request, truncated).
 *
 * Every session is rendered as a TWO-LINE block: the timestamp on the first
 * line and the description on the second. The session id travels with the
 * block in its `data-session-id` attribute (and as the hover title), so the id
 * is part of the HTML without becoming a third visible line.
 *
 * The CSV store the session was read from is NOT drawn on the row; it is kept
 * in the HTML instead, as the block's `data-from-file` attribute and as part of
 * its hover title.
 *
 * The listing follows the ACTIVE model: renderer.ts calls
 * setSessionsModelName() whenever the active model changes, and the list is
 * reloaded every time the tab is shown (onShow) or refreshed (refresh).
 *
 * Hiding the tab releases the rendered rows (the dock keeps the panel in the
 * DOM, so they would otherwise stay alive for the whole run); showing it again
 * rebuilds the list from the bridge.
 *
 * Older data lives in the archived stores a rolling flush leaves behind, so
 * when the newest page reports `hasMore` a 'load older' BAR is drawn after the
 * last row: each click appends the sessions of exactly ONE older store,
 * keeping the rows already shown.
 *
 * Hovering a row reveals an EXPAND button on its right. Clicking it reads the
 * session the row stands for - by the id the row carries in `data-session-id`,
 * from the store it carries in `data-from-file` - through the
 * window.axle.readSession bridge (AxleSession.read in the main process), and
 * draws its turns in a body below the two lines. Clicking again releases that
 * body, so a read only happens when one is asked for.
 *
 * A turn is drawn as its request plus the model's 'md' messages, each clipped
 * to 300 characters; the raw content of the response half is never drawn. It
 * is that raw content, though, that the turn's hover tooltip reveals as the
 * response action json - the panel lives in src/hoverTip.ts and is the same one
 * the chat log uses for its 'exec_action' bubbles.
 *
 * Presentation lives in src/sessionsTab.css (.sessions-*, .session-*).
 */

import './sessionsTab.css';
import type { RightTabContext, RightTabInstance } from './rightWorkspace';
import type { StoredSession, StoredTurn } from './preload';
import { actionTipRows, attachHoverTip, hideHoverTip } from './hoverTip';
import { openSessionDetail } from './sessionDetail';
import { attachTurnDetailButton, type TurnDetailEntry } from './turnDetail';

/** The dock tab id used to open this view. */
export const SESSIONS_TAB_ID = 'sessions';

/** One stored session as summarized by the main process. */
interface SessionSummary {
  sessionId: string;
  timestamp: string;
  description: string;
  /**
   * File name (no path) of the CSV store the summary was read from, e.g.
   * `dGVzdA.csv`. Kept in the row markup as `data-from-file` and used as the
   * paging token: passing it back reads the next older store.
   */
  fromFile: string;
  /** Whether an older store exists past {@link SessionSummary.fromFile}. */
  hasMore: boolean;
}

/** Bridge methods used by this view (subset of window.axle). */
interface SessionsBridge {
  getAllSessions(modelName?: string, currentFile?: string): Promise<SessionSummary[]>;
  /**
   * Read one stored session by id (pure read, no flush). `fromFile` names the
   * store the row was listed from, so an archived session stays readable.
   */
  readSession(
    modelName: string | undefined,
    sessionId: string,
    fromFile?: string
  ): Promise<{ ok: boolean; session?: StoredSession; error?: string }>;
  /**
   * Switch the model to a stored session and seed its history from it, so the
   * next message continues that conversation.
   */
  loadSession(modelName: string | undefined, sessionId: string): Promise<{ ok: boolean; error?: string }>;
}

/** Model whose sessions are listed, kept in sync by renderer.ts. */
let sessionsModelName: string | undefined;

/** The list element of the mounted view, or null while it is not mounted. */
let listEl: HTMLElement | null = null;

/**
 * Paging state of the list.
 *
 * `pageFile` is the store the last rendered page was read from, so it is the
 * token the next page is requested with; `pageHasMore` says whether an OLDER
 * store exists past it. `renderedIds` keeps an appended page from repeating a
 * session that is already on screen, and `moreEl` is the 'load older' bar.
 */
let pageFile: string | undefined;
let pageHasMore = false;
const renderedIds = new Set<string>();
/**
 * The sessions actually on screen, in rendered order (newest first, plus
 * whatever older pages were appended). Handed to the detail dialog so its
 * up/down buttons can step through exactly the rows the user can see.
 */
const renderedItems: SessionSummary[] = [];
let moreEl: HTMLElement | null = null;

/** True while a page request is in flight, so a double click cannot stack. */
let loadingPage = false;

/**
 * Whether the tab is currently on screen. The dock keeps a hidden panel in the
 * DOM, so this flag lets the view skip rendering work while it is off screen:
 * a model switch must not refill a panel nobody is looking at.
 */
let visible = false;

/**
 * Point the tab at another model. Called by renderer.ts whenever the active
 * model changes, so the panel always lists the sessions of the model in focus.
 */
export function setSessionsModelName(name: string): void {
  sessionsModelName = name;
  void refreshSessions();
}

/** Read the bridge; kept narrow so this file only depends on what it uses. */
function getBridge(): SessionsBridge | undefined {
  const axle = (window as unknown as { axle?: SessionsBridge }).axle;
  return axle;
}

/**
 * Render a timestamp for display. The stored value is ISO-8601, which is
 * verbose in a narrow dock, so it is shown in the local format; a value that
 * cannot be parsed is shown verbatim instead of as 'Invalid Date'.
 */
function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return timestamp;
  }
  return date.toLocaleString();
}

/**
 * Render one page of sessions.
 *
 * `replace` renders the FIRST page: the list is cleared, the paging state and
 * the ids already shown are reset, and an empty page shows the empty message.
 * The leading row of that page is the ACTIVE session of the agent: getAll()
 * lists one row per session id sorted by timestamp descending, so the newest
 * row - the one the live store is still appending to - comes first. While that
 * session has recorded no turn there is nothing to show (its description is
 * the first turn's request), so it is SKIPPED and the rest of the page renders
 * normally; a first page left with no row falls back to the empty message.
 *
 * Otherwise the page is APPENDED to what is on screen, skipping sessions that
 * are already there, so loading an older archive never duplicates a row.
 *
 * The paging state is taken from the LAST item of `pageItems` - the rows
 * actually rendered - because `fromFile` and `hasMore` describe the store the
 * page was read from and whether an older one exists behind it. Both flags are
 * uniform within a page, so dropping the skipped leading row does not change
 * the token.
 */
function renderSessions(items: SessionSummary[], replace: boolean): void {
  if (!listEl) {
    return;
  }

  if (replace) {
    listEl.textContent = '';
    resetPaging();
  }

  // The FRESH first page leads with the ACTIVE session of the agent: getAll()
  // lists one row per session id sorted by timestamp descending, so the newest
  // row - the one the live store is still appending to - comes first. Until
  // that session records a turn it has nothing to show (its description is the
  // first turn's request), so it is skipped instead of opening the list on a
  // blank placeholder. An APPENDED page is untouched: its rows come from an
  // older store, where the leading row is a finished session like the others.
  let pageItems = items;
  if (replace && items.length > 0) {
    const active = items[0];
    if ((active.description ?? '').trim().length === 0) {
      pageItems = items.slice(1);
    }
  }

  if (replace && pageItems.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sessions-empty';
    empty.textContent = 'No sessions recorded for this model yet.';
    listEl.appendChild(empty);
    return;
  }

  // First row actually appended by this call, so an appended page can be
  // scrolled into view instead of silently growing below the fold.
  let firstNewRow: HTMLElement | null = null;

  for (const item of pageItems) {
    if (renderedIds.has(item.sessionId)) {
      continue;
    }

    const row = document.createElement('div');
    row.className = 'session-item';
    row.dataset.sessionId = item.sessionId;
    row.dataset.fromFile = item.fromFile;
    row.title = `${item.sessionId} (${item.fromFile})`;

    // The two visible lines sit in their own wrapper, so the expand button can
    // be pinned to the right of them without becoming a third line.
    const head = document.createElement('div');
    head.className = 'session-head';

    const text = document.createElement('div');
    text.className = 'session-text';

    const time = document.createElement('div');
    time.className = 'session-time';
    // The source store is not drawn: it stays in the markup only.
    time.textContent = formatTimestamp(item.timestamp);

    const desc = document.createElement('div');
    desc.className = 'session-desc';
    desc.textContent = item.description || '(no description)';

    text.appendChild(time);
    text.appendChild(desc);
    head.appendChild(text);
    head.appendChild(buildLoadButton(item));
    head.appendChild(buildDetailButton(item));
    head.appendChild(buildExpandButton(row));

    row.appendChild(head);
    listEl.appendChild(row);
    renderedIds.add(item.sessionId);
    // Keep the summary in RENDER order, so the detail dialog's up/down buttons
    // step through the rows exactly as they appear (newest first).
    renderedItems.push(item);
    if (firstNewRow === null) {
      firstNewRow = row;
    }
  }

  // The token comes from the rows actually rendered: the leading active
  // session may have been skipped above, and it must not be the row the next
  // page is requested with.
  const last = pageItems[pageItems.length - 1];
  if (last === undefined) {
    pageFile = undefined;
    pageHasMore = false;
    return;
  }
  pageFile = last.fromFile;
  pageHasMore = last.hasMore;

  // An appended page lands BELOW the last visible row, and the list keeps its
  // scroll position, so without this the click would look like it did nothing.
  if (!replace && firstNewRow !== null) {
    firstNewRow.scrollIntoView({ block: 'nearest' });
  }
}

/** Show a failure inside the list instead of leaving it silently empty. */
function renderError(error: unknown): void {
  if (!listEl) {
    return;
  }
  const reason = error instanceof Error ? error.message : String(error);
  listEl.textContent = '';
  const el = document.createElement('div');
  el.className = 'sessions-empty';
  el.textContent = `Failed to load sessions: ${reason}`;
  listEl.appendChild(el);
}

/**
 * Release the rendered session blocks.
 *
 * The dock keeps a hidden panel in the DOM, so without this the blocks (and
 * their text nodes) would stay alive for as long as the app runs. Called when
 * the tab stops being active; the list is rebuilt on the next show.
 */
export function clearSessions(): void {
  visible = false;
  // The rows are about to be released, so any panel anchored to one of them
  // goes first - which also puts the row's parked session-id title back.
  hideHoverTip();
  // The rendered pages go away, so their paging state goes with them: the next
  // show starts over at the live store instead of resuming mid-chain.
  resetPaging();
  if (!listEl) {
    return;
  }
  listEl.textContent = '';
}

/** Forget the page currently shown, so the next load starts at the live store. */
function resetPaging(): void {
  pageFile = undefined;
  pageHasMore = false;
  renderedIds.clear();
  // The rows those summaries described are about to go, so the navigation
  // order the detail dialog walks goes with them.
  renderedItems.length = 0;
  clearMoreBar();
  loadingPage = false;
}

/** Remove the 'load older' bar from the list, if it is on screen. */
function clearMoreBar(): void {
  if (!moreEl) {
    return;
  }
  moreEl.remove();
  moreEl = null;
}

/**
 * Render the 'load older' bar after the last row.
 *
 * The bar is shown only while an OLDER store exists (`pageHasMore`) and there
 * is at least one row to sit under. Clicking it appends the sessions of the
 * next older store, which is one file further back in the model's store chain.
 */
function renderMoreBar(): void {
  if (!listEl || !pageHasMore || renderedIds.size === 0) {
    return;
  }

  const bar = document.createElement('div');
  bar.className = 'sessions-more';

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sessions-more-btn';
  // The icon carries no text, so the button keeps an accessible name.
  button.title = 'Load older sessions';
  button.setAttribute('aria-label', 'Load older sessions');
  button.appendChild(buildChevronDown());
  button.addEventListener('click', () => {
    void loadPage(pageFile, false);
  });

  bar.appendChild(button);
  listEl.appendChild(bar);
  moreEl = bar;
}

/**
 * Build the double chevron pointing down, the 'load older' affordance.
 *
 * The paths are built with the DOM api rather than an innerHTML literal, and
 * they stroke with `currentColor`, so the icon simply follows the button's
 * gray text colour (and its white hover state) without extra rules.
 */
function buildChevronDown(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('width', '20');
  icon.setAttribute('height', '20');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');

  for (const offset of [4.5, 9.5]) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', `M3.5 ${offset} 8 ${offset + 4.5} 12.5 ${offset}`);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    icon.appendChild(path);
  }

  return icon;
}

/** Rows whose session is being read, so a double click cannot stack reads. */
const readingRows = new WeakSet<HTMLElement>();

/**
 * Build the single chevron pointing right, the 'expand' affordance.
 *
 * Like {@link buildChevronDown} it is drawn with the DOM api and strokes with
 * `currentColor`, so it follows the button's own colour.
 */
function buildChevronRight(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('width', '20');
  icon.setAttribute('height', '20');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');

  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M6 3.5 10.5 8 6 12.5');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  icon.appendChild(path);

  return icon;
}

/**
 * Build the expand button pinned to the right of a session row.
 *
 * The button is hidden by CSS until the row is hovered (or expanded), so the
 * list stays calm; the row it belongs to is captured here, which is how the
 * click learns WHICH session to read - the id and source store travel in the
 * row's `data-session-id` / `data-from-file` attributes.
 */
function buildExpandButton(row: HTMLElement): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'session-expand';
  button.title = 'Show session';
  button.setAttribute('aria-label', 'Show session');
  button.setAttribute('aria-expanded', 'false');
  button.appendChild(buildChevronRight());

  button.addEventListener('click', (event) => {
    // The row itself has no action, but stopping here keeps the toggle from
    // ever bubbling into a future row-level handler.
    event.stopPropagation();
    void toggleSession(row, button);
  });

  return button;
}

/**
 * Build the icon of the detail button: a page with text lines in it.
 *
 * Drawn with the DOM api and stroked with `currentColor`, like the chevrons, so
 * it follows the button's own colour without extra rules.
 */
function buildDetailIcon(): SVGSVGElement {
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

/**
 * Build the DETAIL button of a session row.
 *
 * Where the expand button unfolds the turns INSIDE the list, this one opens the
 * session detail modal (src/sessionDetail.ts), which reads the same session by
 * id but has room for a searchable, selectable view of it. The id and source
 * store travel to the modal exactly as they travel to the read, so an archived
 * session opens just as well.
 *
 * Like the expand button it is hidden by CSS until the row is hovered.
 */
function buildDetailButton(item: SessionSummary): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'session-detail-btn';
  button.title = 'Open session details';
  button.setAttribute('aria-label', 'Open session details');
  button.appendChild(buildDetailIcon());

  button.addEventListener('click', (event) => {
    // The row itself has no action, so keep the click from ever bubbling.
    event.stopPropagation();
    const bridge = getBridge();
    if (!bridge) {
      return;
    }
    openSessionDetail({
      bridge,
      modelName: sessionsModelName,
      sessionId: item.sessionId,
      fromFile: item.fromFile,
      description: item.description,
      // The rows currently on screen, in render order, so the modal's up/down
      // buttons step between the sessions the user can actually see.
      sessions: renderedItems.map((entry) => ({
        sessionId: entry.sessionId,
        fromFile: entry.fromFile,
        description: entry.description,
      })),
    });
  });

  return button;
}

/**
 * Build the icon of the load button: a page with an arrow pointing INTO it.
 *
 * Drawn with the DOM api and stroked with `currentColor`, so it follows the
 * button's own colour like the other two icons.
 */
function buildLoadIcon(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('width', '20');
  icon.setAttribute('height', '20');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');

  // The page outline the arrow points into.
  const page = document.createElementNS(ns, 'path');
  page.setAttribute('d', 'M3 2.5h10v11H3z');
  page.setAttribute('fill', 'none');
  page.setAttribute('stroke', 'currentColor');
  page.setAttribute('stroke-width', '1.3');
  page.setAttribute('stroke-linejoin', 'round');
  icon.appendChild(page);

  // The arrow: a shaft plus a downward head resting on the page's floor.
  const shaft = document.createElementNS(ns, 'path');
  shaft.setAttribute('d', 'M8 4.5v5');
  shaft.setAttribute('fill', 'none');
  shaft.setAttribute('stroke', 'currentColor');
  shaft.setAttribute('stroke-width', '1.4');
  shaft.setAttribute('stroke-linecap', 'round');
  icon.appendChild(shaft);

  const head = document.createElementNS(ns, 'path');
  head.setAttribute('d', 'M5.8 7.4 8 9.6l2.2-2.2');
  head.setAttribute('fill', 'none');
  head.setAttribute('stroke', 'currentColor');
  head.setAttribute('stroke-width', '1.4');
  head.setAttribute('stroke-linecap', 'round');
  head.setAttribute('stroke-linejoin', 'round');
  icon.appendChild(head);

  return icon;
}

/**
 * Build the LOAD button of a session row.
 *
 * It switches the model to this session: the main process flushes the live
 * session, restores the stored one under a new id and replays its turns into
 * the model's history, so the next chat message continues the restored
 * conversation instead of starting a fresh one.
 *
 * Because this REPLACES the live conversation, the row shows the outcome in
 * place: the button disables itself while the load runs, a failure is written
 * into the list as a note (the same style as a load error), and a success marks
 * the row so it is visible which session the model is now continuing.
 */
function buildLoadButton(item: SessionSummary): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'session-load-btn';
  button.title = 'Load this session into the conversation';
  button.setAttribute('aria-label', 'Load this session into the conversation');
  button.appendChild(buildLoadIcon());

  button.addEventListener('click', (event) => {
    // The row itself has no action, so keep the click from ever bubbling.
    event.stopPropagation();
    const bridge = getBridge();
    if (!bridge) {
      return;
    }
    button.disabled = true;
    void (async () => {
      try {
        const result = await bridge.loadSession(sessionsModelName, item.sessionId);
        if (!result.ok) {
          showLoadNote(`Failed to load session: ${result.error ?? 'unknown error'}`);
          return;
        }
        // Mark the row whose session the model is now continuing, clearing the
        // marker from whichever row carried it before.
        const list = listEl;
        if (list) {
          for (const row of Array.from(list.querySelectorAll<HTMLElement>('.session-item'))) {
            row.classList.remove('session-loaded');
          }
        }
        const row = button.closest<HTMLElement>('.session-item');
        if (row) {
          row.classList.add('session-loaded');
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        showLoadNote(`Failed to load session: ${reason}`);
      } finally {
        button.disabled = false;
      }
    })();
  });

  return button;
}

/** Show a load failure at the top of the list, without dropping the rows. */
function showLoadNote(message: string): void {
  if (!listEl) {
    return;
  }
  const note = document.createElement('div');
  note.className = 'sessions-empty';
  note.textContent = message;
  listEl.prepend(note);
}

/** Whether the row currently shows the body of its session. */
function isExpanded(row: HTMLElement): boolean {
  return row.dataset.expanded === 'true';
}

/**
 * Expand the row's session, or release it when it is already open.
 *
 * The session is read on EXPAND only, so nothing is unzipped while the list is
 * merely displayed; collapsing drops the rendered body again.
 */
async function toggleSession(row: HTMLElement, button: HTMLButtonElement): Promise<void> {
  if (isExpanded(row)) {
    collapseSession(row, button);
    return;
  }
  await expandSession(row, button);
}

/**
 * Read the session the row stands for and draw its turns below its two lines.
 *
 * The read goes through window.axle.readSession, i.e. AxleSession.read in the
 * main process, using the id and source store the row carries in its markup, so
 * an archived session stays readable. A failure (missing record, broken
 * payload) is shown INSIDE the body and leaves the row expanded, so the next
 * click simply closes it instead of retrying silently.
 */
async function expandSession(row: HTMLElement, button: HTMLButtonElement): Promise<void> {
  if (readingRows.has(row)) {
    return;
  }
  const bridge = getBridge();
  const sessionId = row.dataset.sessionId;
  if (!bridge || !sessionId) {
    return;
  }
  const fromFile = row.dataset.fromFile;

  readingRows.add(row);
  row.classList.add('session-busy');

  // A retry after a failure may find a body already on screen: release it so
  // the row never ends up with two.
  row.querySelector('.session-body')?.remove();

  const body = document.createElement('div');
  body.className = 'session-body';
  const note = document.createElement('div');
  note.className = 'session-body-note';
  note.textContent = 'Loading session...';
  body.appendChild(note);
  row.appendChild(body);

  try {
    const result = await bridge.readSession(sessionsModelName, sessionId, fromFile);
    // The tab may have been hidden (which releases the rows) while the read was
    // in flight, so a detached row has nowhere to draw into.
    if (!row.isConnected) {
      return;
    }
    if (!result.ok || !result.session) {
      note.textContent = `Failed to read session: ${result.error ?? 'unknown error'}`;
    } else {
      body.textContent = '';
      renderSessionBody(body, result.session);
    }
    markExpanded(row, button);
  } catch (error) {
    console.error('[sessionsTab] failed to read session:', error);
    if (row.isConnected) {
      const reason = error instanceof Error ? error.message : String(error);
      note.textContent = `Failed to read session: ${reason}`;
      markExpanded(row, button);
    }
  } finally {
    readingRows.delete(row);
    row.classList.remove('session-busy');
  }
}

/** Switch the row (and its button) into the expanded state. */
function markExpanded(row: HTMLElement, button: HTMLButtonElement): void {
  row.dataset.expanded = 'true';
  row.classList.add('session-expanded');
  button.title = 'Hide session';
  button.setAttribute('aria-label', 'Hide session');
  button.setAttribute('aria-expanded', 'true');
  button.replaceChildren(buildChevronDown());
}

/** Release the rendered body of a row and restore its collapsed state. */
function collapseSession(row: HTMLElement, button: HTMLButtonElement): void {
  // The turn tip belongs to a body that is about to go away, so it is dropped
  // first - which also puts the row's parked session-id title back.
  hideHoverTip();
  row.querySelector('.session-body')?.remove();
  delete row.dataset.expanded;
  row.classList.remove('session-expanded');
  button.title = 'Show session';
  button.setAttribute('aria-label', 'Show session');
  button.setAttribute('aria-expanded', 'false');
  button.replaceChildren(buildChevronRight());
}

/** One rendered conversation together with the elements that fold it. */
interface ConversationFold {
  /** The conversation wrapper, so its folded class can be toggled. */
  group: HTMLElement;
  /** The turns wrapper, hidden while the conversation is collapsed. */
  body: HTMLElement;
  /** Chevron button sitting in the conversation bar. */
  toggle: HTMLButtonElement;
  /** Conversation id, used in the button's accessible label. */
  cvsId: string;
  /** True while the conversation's turns are folded away. */
  collapsed: boolean;
}

/**
 * Build the fold chevron of a conversation: down while it is expanded, right
 * while it is collapsed.
 *
 * Drawn with the DOM api and stroked with `currentColor`, like the other icons
 * of the list, so it simply follows the button's own colour.
 */
function buildCvsChevron(collapsed: boolean): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('width', '14');
  icon.setAttribute('height', '14');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');

  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', collapsed ? 'M6 3.5 10.5 8 6 12.5' : 'M3.5 6 8 10.5 12.5 6');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  icon.appendChild(path);

  return icon;
}

/** Build the chevron button that folds one conversation of the body. */
function buildCvsToggle(cvsId: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'session-cvs-toggle';
  button.title = 'Collapse conversation';
  button.setAttribute('aria-label', `Collapse conversation ${cvsId}`);
  button.setAttribute('aria-expanded', 'true');
  button.appendChild(buildCvsChevron(false));
  return button;
}

/** Fold or unfold one conversation and refresh its chevron. */
function setCvsCollapsed(fold: ConversationFold, collapsed: boolean): void {
  fold.collapsed = collapsed;
  fold.body.hidden = collapsed;
  fold.group.classList.toggle('session-cvs-collapsed', collapsed);
  const label = collapsed ? 'Expand conversation' : 'Collapse conversation';
  fold.toggle.title = label;
  fold.toggle.setAttribute('aria-label', `${label} ${fold.cvsId}`);
  fold.toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  fold.toggle.replaceChildren(buildCvsChevron(collapsed));
}

/**
 * Draw the turns of a stored session into its body.
 *
 * Conversations are drawn in stored order and every turn as its request
 * followed by its 'md' messages, so the body reads like the conversation did
 * (see {@link buildTurnBlock}). A session that recorded no turn at all says so
 * instead of leaving an empty box.
 */
function renderSessionBody(body: HTMLElement, session: StoredSession): void {
  // Every turn of the session, in drawing order, so the turn dialog opened from
  // any of them can step between neighbours with its header arrows (see
  // src/turnDetail.ts).
  const turnEntries: TurnDetailEntry[] = [];
  for (const cvs of session.conversations) {
    for (const turn of cvs.turns) {
      turnEntries.push({ turn: turn, sessionId: session.sessionId, cvsId: cvs.cvsId });
    }
  }

  let turnCount = 0;

  for (const cvs of session.conversations) {
    if (cvs.turns.length === 0) {
      continue;
    }

    const group = document.createElement('div');
    group.className = 'session-cvs';

    // The conversation bar: a chevron that folds this conversation, then the
    // title that names it. Folded, only the bar stays visible.
    const bar = document.createElement('div');
    bar.className = 'session-cvs-bar';

    const toggle = buildCvsToggle(cvs.cvsId);
    bar.appendChild(toggle);

    const title = document.createElement('div');
    title.className = 'session-cvs-title';
    title.textContent = `${cvs.cvsId} - ${cvs.turns.length} turn(s)`;
    bar.appendChild(title);

    group.appendChild(bar);

    // Every turn lives under this wrapper, which is what a fold hides.
    const turns = document.createElement('div');
    turns.className = 'session-cvs-turns';
    group.appendChild(turns);

    for (const turn of cvs.turns) {
      turns.appendChild(buildTurnBlock(turn, session.sessionId, cvs.cvsId, turnEntries));
      turnCount += 1;
    }

    // The fold starts open; a click flips it and repaints the chevron.
    const fold: ConversationFold = {
      group: group,
      body: turns,
      toggle: toggle,
      cvsId: cvs.cvsId,
      collapsed: false,
    };
    toggle.addEventListener('click', () => {
      setCvsCollapsed(fold, !fold.collapsed);
    });
    setCvsCollapsed(fold, false);

    body.appendChild(group);
  }

  if (turnCount === 0) {
    const note = document.createElement('div');
    note.className = 'session-body-note';
    note.textContent = 'This session has no turns recorded.';
    body.appendChild(note);
  }
}

/** Longest message text drawn per message; longer text is ellipsized. */
const MAX_MESSAGE_CHARS = 300;

/**
 * Draw one turn: its request, then the 'md' messages it recorded.
 *
 * Only messages whose format is 'md' are drawn - the markdown the model
 * surfaced - and the raw content of the response half is skipped entirely, so
 * the body previews what was actually said instead of the protocol envelope.
 * Every message is clipped by {@link truncateMessage}; a message that carries
 * no text is skipped, as there is nothing to show.
 *
 * The turn is also wired to the hover tooltip that reveals its response action
 * json (see {@link attachTurnTooltip}).
 *
 * The block carries the turn's message id in `data-msg-id`, the way a session
 * row carries `data-session-id`, so it can be traced back to the stored turn.
 * Hovering it reveals a 'details' button that opens the full turn dialog (see
 * src/turnDetail.ts), which draws every field of the turn without clipping.
 */
function buildTurnBlock(
  turn: StoredTurn,
  sessionId: string,
  cvsId: string,
  turns: TurnDetailEntry[]
): HTMLElement {
  const block = document.createElement('div');
  block.className = 'session-turn';
  // The turn's message id travels in the markup, like a session row's
  // data-session-id, so the block can be traced back to the stored turn.
  block.dataset.msgId = turn.msgId;

  const request = turn.request ? turn.request.content : '';
  const from = (turn.request ? turn.request.from : '') ?? '';
  block.appendChild(buildTurnLine('request', truncateMessage(request), from));

  for (const protocol of turn.messages ?? []) {
    if (protocol.format !== 'md') {
      continue;
    }
    const content = protocol.message ?? '';
    if (content.length === 0) {
      continue;
    }
    block.appendChild(buildTurnLine('response', truncateMessage(content), ''));
  }

  attachTurnTooltip(block, turn);
  // Hovering the turn also reveals a 'details' button in its top-right corner:
  // it opens the full turn dialog (src/turnDetail.ts), which draws every field
  // of the turn without clipping anything.
  attachTurnDetailButton(block, {
    turn: turn,
    sessionId: sessionId,
    cvsId: cvsId,
    turns: turns,
  });
  return block;
}

/**
 * Clip a message to {@link MAX_MESSAGE_CHARS}, the ellipsis INSIDE the limit.
 *
 * The body only previews a stored message, which may be an entire document, so
 * a long text keeps 299 characters and ends in an ellipsis; a text that already
 * fits is returned unchanged.
 */
function truncateMessage(content: string): string {
  if (content.length <= MAX_MESSAGE_CHARS) {
    return content;
  }
  return `${content.slice(0, MAX_MESSAGE_CHARS - 1)}\u2026`;
}

/**
 * Row whose native session-id title is parked while the turn tip is up.
 *
 * Every row carries the session id (and store) as its `title`, which would pop
 * up as a second, native tooltip over the turn area. The attribute is therefore
 * taken off the row while the panel is shown and put back when it goes away, so
 * the id stays discoverable without fighting the panel.
 */
let parkedTitleRow: HTMLElement | null = null;
/** Title text taken off {@link parkedTitleRow}, restored verbatim. */
let parkedTitleText = '';

/** Take the native session-id title off the row that owns `target`. */
function parkTurnRowTitle(target: HTMLElement): void {
  const row = target.closest<HTMLElement>('.session-item');
  if (row && parkedTitleRow === row) {
    return;
  }
  restoreParkedTitle();
  if (!row) {
    return;
  }
  const title = row.getAttribute('title');
  if (title === null) {
    return;
  }
  parkedTitleRow = row;
  parkedTitleText = title;
  row.removeAttribute('title');
}

/**
 * Put the parked title back on its row.
 *
 * Guarded by `hasAttribute`: a row that was re-rendered in the meantime owns a
 * fresh title and must not have it overwritten by the old one.
 */
function restoreParkedTitle(): void {
  if (!parkedTitleRow) {
    return;
  }
  if (!parkedTitleRow.hasAttribute('title')) {
    parkedTitleRow.setAttribute('title', parkedTitleText);
  }
  parkedTitleRow = null;
  parkedTitleText = '';
}

/**
 * Reveal the turn's action json while the pointer is over the turn area.
 *
 * The text comes from the response half of the turn - the raw model output the
 * agent parsed - and is read once here, so hovering never touches the store.
 * The panel itself lives in src/hoverTip.ts, which is what makes it identical
 * to the 'exec_action' tooltip in the chat log and lets the pointer travel onto
 * it to read, highlight and copy the json.
 */
function attachTurnTooltip(block: HTMLElement, turn: StoredTurn): void {
  const text = turn.response ? turn.response.content : '';
  if (text.trim().length === 0) {
    return;
  }

  attachHoverTip(block, () => actionTipRows(text, MAX_MESSAGE_CHARS), {
    // The row's own tooltip would pop up over the turn area and fight the
    // panel, so it is parked for as long as the panel is on screen.
    onShow: (target) => parkTurnRowTitle(target),
    onHide: restoreParkedTitle,
  });
}

/** Build one labelled half of a turn (the request or the response). */
function buildTurnLine(kind: 'request' | 'response', content: string, from: string): HTMLElement {
  const line = document.createElement('div');
  line.className = `session-turn-${kind}`;

  const label = document.createElement('span');
  label.className = 'session-turn-label';
  label.textContent = kind === 'request' ? ((from === 'user') ? 'You' : 'Auto') : 'Model';

  const value = document.createElement('span');
  value.className = 'session-turn-text';
  value.textContent = content.length > 0 ? content : '(no content)';

  line.appendChild(label);
  line.appendChild(value);
  return line;
}

/**
 * Load one page of sessions and render it.
 *
 * `currentFile` selects the store: omitted reads the live store, a store's own
 * name reads its newest archive, and an archive's name reads the next older
 * one - so each click walks one file further back. `replace` renders a fresh
 * first page; otherwise the page is appended to what is already shown.
 *
 * The bar is dropped before the request so it cannot be clicked twice, and it
 * is rebuilt afterwards from the new page's `hasMore`. A failure keeps the
 * rendered rows and the bar (only a first page falls back to the message), so
 * a transient error never wipes the list.
 */
export async function loadPage(currentFile: string | undefined, replace: boolean): Promise<void> {
  if (!listEl || loadingPage) {
    return;
  }
  const bridge = getBridge();
  if (!bridge) {
    return;
  }

  loadingPage = true;
  clearMoreBar();
  try {
    const items = await bridge.getAllSessions(sessionsModelName, currentFile);
    renderSessions(items ?? [], replace);
    renderMoreBar();
  } catch (error) {
    console.error('[sessionsTab] failed to load sessions:', error);
    if (replace) {
      renderError(error);
    } else {
      renderMoreBar();
    }
  } finally {
    loadingPage = false;
  }
}

/**
 * Reload the session list from the LIVE store, discarding any pages loaded
 * before (the tab reset, the model changed, or the user asked for a refresh).
 */
export async function refreshSessions(): Promise<void> {
  if (!listEl || !visible) {
    return;
  }
  await loadPage(undefined, true);
}

/**
 * Build the tab content: a scrollable list of the stored sessions. The list is
 * reloaded on first mount, every time the tab is shown and on explicit refresh.
 */
export function buildSessionsView(ctx: RightTabContext): RightTabInstance {
  const root = document.createElement('div');
  root.className = 'sessions-view';

  const list = document.createElement('div');
  list.className = 'sessions-list';
  root.appendChild(list);
  listEl = list;

  ctx.container.appendChild(root);
  // No load here: the dock activates the tab right after mounting, so onShow
  // performs the first load.

  return {
    el: root,
    onShow(): void {
      visible = true;
      void refreshSessions();
    },
    onHide(): void {
      // Release the rendered blocks while the panel is off screen.
      clearSessions();
    },
    refresh(): void {
      void refreshSessions();
    },
    dispose(): void {
      visible = false;
      resetPaging();
      listEl = null;
    },
  };
}
