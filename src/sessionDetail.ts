/**
 * sessionDetail.ts - the 'session detail' modal of the 'Sessions' tab.
 *
 * A row in the Sessions list opens this dialog through its DETAIL button. The
 * session is read by id through the same window.axle.readSession bridge the row
 * uses (AxleSession.read in the main process), so an archived session stays
 * readable, and its conversations are drawn in stored order: the request of a
 * turn first, then EVERY message of the turn in array order.
 *
 * The response half of a turn is deliberately NOT drawn: its content is the
 * raw action json the agent parsed, which is a machine payload rather than
 * something to read. (The row's hover tooltip still shows it as json.)
 *
 * Every piece of text is clipped to {@link DETAIL_TEXT_LIMIT} characters so one
 * huge message cannot bury the rest of the session.
 *
 * The body text is SELECTABLE (`user-select: text`), so a message can be
 * highlighted and copied out of the dialog.
 *
 * Searching: the header carries a search box that is focused with Ctrl+F. It
 * highlights every match inside the rendered text (never inside the dialog
 * chrome), reports 'n/total' and steps through the matches with Enter, the
 * arrow buttons or Shift+Enter, scrolling the active one into view.
 *
 * Navigating: the header's up/down buttons step to the PREVIOUS (newer) and
 * NEXT (older) session of the ordered list the dialog was opened with - the
 * rows the Sessions list is showing. Stepping re-opens the dialog on the
 * neighbour, so only one modal is ever on screen. Without such a list (or when
 * the open session is not in it) both buttons are disabled.
 *
 * Collapsing: each conversation bar carries a chevron that folds its turns
 * away, and the header carries a session-wide button that folds every
 * conversation at once - and unfolds them all once everything is folded.
 *
 * Only ONE dialog exists at a time: opening another first closes the previous
 * one, so its document-level key handler cannot linger.
 */

import './sessionDetail.css';
import type { StoredProtocol, StoredSession, StoredTurn } from './preload';
import { actionTipRows, attachHoverTip, hideHoverTip } from './hoverTip';
import { attachTurnDetailButton, type TurnDetailEntry } from './turnDetail';

/** Bridge methods used by this dialog (subset of window.axle). */
import { CHEVRON_UP_SVG, CHEVRON_DOWN_SVG, CHEVRON_RIGHT_SVG, CHEVRON_ALL_UP_SVG, CHEVRON_ALL_DOWN_SVG } from './icons';
export interface SessionDetailBridge {
  /**
   * Read one stored session by id (pure read, no flush). `fromFile` names the
   * store the row was listed from, so an archived session stays readable.
   */
  readSession(
    modelName: string | undefined,
    sessionId: string,
    fromFile?: string
  ): Promise<{ ok: boolean; session?: StoredSession; error?: string }>;
}

/**
 * One session the header's up/down buttons can step to.
 *
 * The list is the ORDERED set of sessions the dialog was opened from (the
 * rows the 'Sessions' list is showing, newest first), so stepping down walks
 * towards older sessions and stepping up walks back towards newer ones.
 */
export interface SessionDetailEntry {
  /** Id of the session to read. */
  sessionId: string;
  /** Store the session was listed from, so an archive stays readable. */
  fromFile?: string;
  /** Row description, shown under the title while the read is in flight. */
  description?: string;
}

/** What the dialog needs to open. */
export interface SessionDetailOptions {
  /** Bridge used for the read. */
  bridge: SessionDetailBridge;
  /** Model the session belongs to. */
  modelName?: string;
  /** Id of the session to read. */
  sessionId: string;
  /** Store the row was listed from, so an archive stays readable. */
  fromFile?: string;
  /** Row description, shown under the title while the read is in flight. */
  description?: string;
  /**
   * Ordered sessions the header's up/down buttons step through. When it is
   * omitted (or the id is not in it) the buttons are disabled, so the dialog
   * still opens as before for a caller that has no list to walk.
   */
  sessions?: SessionDetailEntry[];
}

/**
 * Longest text drawn per block, in characters.
 *
 * Same budget the row preview uses: a session holds whole documents, and the
 * dialog is for finding a turn, not for reading all of them at once.
 */
const DETAIL_TEXT_LIMIT = 300;

/** The overlay currently open, if any, so a second open replaces it. */
let openOverlay: HTMLElement | null = null;
/** Key handler registered by the open dialog, removed when it closes. */
let openKeyHandler: ((event: KeyboardEvent) => void) | null = null;
/** Restores the focus that was taken when the dialog opened. */
let openRestoreFocus: (() => void) | null = null;

/**
 * Clip `text` to {@link DETAIL_TEXT_LIMIT}, the ellipsis INSIDE the limit.
 *
 * A text that already fits is returned unchanged, so short messages are never
 * decorated with a misleading ellipsis.
 */
function clipText(text: string): string {
  if (text.length <= DETAIL_TEXT_LIMIT) {
    return text;
  }
  return `${text.slice(0, DETAIL_TEXT_LIMIT - 1)}\u2026`;
}

/** Render an ISO-8601 timestamp in the local format, or verbatim if invalid. */
function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return timestamp;
  }
  return date.toLocaleString();
}

/** Text a stored message carries, whichever field recorded it. */
function messageText(protocol: StoredProtocol): string {
  if (typeof protocol.message === 'string' && protocol.message.length > 0) {
    return protocol.message;
  }
  if (typeof protocol.content === 'string' && protocol.content.length > 0) {
    return protocol.content;
  }
  return '';
}

/** One rendered conversation together with the elements that fold it. */
interface ConversationSection {
  /** The conversation's <section>, so the folded class can be toggled. */
  section: HTMLElement;
  /** The turns wrap, hidden while the conversation is collapsed. */
  body: HTMLElement;
  /** Chevron button sitting in the conversation bar. */
  toggle: HTMLButtonElement;
  /** Conversation id, used in the button's accessible label. */
  cvsId: string;
  /** Whether the conversation is currently folded. */
  collapsed: boolean;
}

/**
 * Fill `button` with static icon markup.
 *
 * Only the constants above (never user text) reach innerHTML, so nothing read
 * from a session can be parsed as markup.
 */
function setButtonIcon(button: HTMLButtonElement, icon: string): void {
  button.innerHTML = icon;
}

/** Fold or unfold one conversation and refresh its chevron. */
function setConversationCollapsed(section: ConversationSection, collapsed: boolean): void {
  section.collapsed = collapsed;
  section.body.hidden = collapsed;
  section.section.classList.toggle('session-detail-cvs-collapsed', collapsed);
  const label = collapsed ? 'Expand conversation' : 'Collapse conversation';
  section.toggle.title = label;
  section.toggle.setAttribute('aria-label', `${label} ${section.cvsId}`);
  section.toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  setButtonIcon(section.toggle, collapsed ? CHEVRON_RIGHT_SVG : CHEVRON_DOWN_SVG);
}

/** Close the open dialog, if any, and release its key handler. */
export function closeSessionDetail(): void {
  // A panel anchored to a turn would outlive the dialog: the turn is about to
  // be detached, so the panel is released first, while its anchor still sits
  // in the document.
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
 * Open the detail dialog of one session.
 *
 * The dialog is drawn immediately with a 'Loading session...' note and filled
 * when the read resolves, so opening it never feels unresponsive. A failed read
 * shows the reason in the same place and leaves the dialog usable (the text can
 * still be selected, Escape still closes it).
 */
export function openSessionDetail(options: SessionDetailOptions): void {
  // One dialog at a time: the previous one owns a document-level key handler.
  closeSessionDetail();

  const { bridge, modelName, sessionId, fromFile, description, sessions } = options;

  // Remember where the focus was, so closing puts it back instead of dropping
  // the user at the top of the document.
  const previousFocus = document.activeElement;
  openRestoreFocus = () => {
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
      previousFocus.focus();
    }
  };

  const overlay = document.createElement('div');
  overlay.className = 'session-detail-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'session-detail-dialog';
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-label', `Session ${sessionId} details`);
  overlay.appendChild(dialog);

  // ---------------------------------------------------------------- header
  const header = document.createElement('div');
  header.className = 'session-detail-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'session-detail-titles';

  const title = document.createElement('div');
  title.className = 'session-detail-title';
  title.textContent = 'Session detail';

  const subtitle = document.createElement('div');
  subtitle.className = 'session-detail-subtitle';
  subtitle.textContent = description && description.length > 0 ? description : sessionId;

  titleWrap.appendChild(title);
  titleWrap.appendChild(subtitle);
  header.appendChild(titleWrap);

  // ------------------------------------------------- session navigation
  // The up/down buttons step through the ORDERED list the dialog was opened
  // from - the rows the Sessions list is showing, newest first - so 'up' walks
  // towards newer sessions and 'down' towards older ones. The list is optional:
  // without it, or when the open session is not in it, both buttons stay
  // disabled and the dialog behaves exactly as before.
  const sessionList = sessions ?? [];
  const currentIndex = sessionList.findIndex((entry) => entry.sessionId === sessionId);

  // Re-open the dialog on a neighbouring session. Opening replaces the current
  // dialog (openSessionDetail closes it first), so only one modal is on screen;
  // the same ordered list travels along, which keeps stepping working.
  const stepTo = (index: number): void => {
    const entry = sessionList[index];
    if (!entry) {
      return;
    }
    openSessionDetail({
      ...options,
      sessionId: entry.sessionId,
      fromFile: entry.fromFile,
      description: entry.description,
      sessions: sessionList,
    });
  };

  const prevSessionBtn = document.createElement('button');
  prevSessionBtn.type = 'button';
  prevSessionBtn.className = 'session-detail-nav-btn';
  prevSessionBtn.title = 'Previous session (newer)';
  prevSessionBtn.setAttribute('aria-label', 'Previous session');
  setButtonIcon(prevSessionBtn, CHEVRON_UP_SVG);
  prevSessionBtn.disabled = currentIndex <= 0;
  prevSessionBtn.addEventListener('click', () => stepTo(currentIndex - 1));

  const nextSessionBtn = document.createElement('button');
  nextSessionBtn.type = 'button';
  nextSessionBtn.className = 'session-detail-nav-btn';
  nextSessionBtn.title = 'Next session (older)';
  nextSessionBtn.setAttribute('aria-label', 'Next session');
  setButtonIcon(nextSessionBtn, CHEVRON_DOWN_SVG);
  nextSessionBtn.disabled = currentIndex < 0 || currentIndex >= sessionList.length - 1;
  nextSessionBtn.addEventListener('click', () => stepTo(currentIndex + 1));

  // The buttons are appended by the search block below, which places them
  // INSIDE the search box now.

  // ---------------------------------------------------------------- search
  // The SEARCH steppers now sit in their own group LEFT of the search box
  // (where the session steppers used to be), so the header reads: search
  // arrows, the box with its counter, then the session arrows.
  const searchNavWrap = document.createElement('div');
  searchNavWrap.className = 'session-detail-nav';

  const searchWrap = document.createElement('div');
  searchWrap.className = 'session-detail-search';

  const searchInput = document.createElement('input');
  searchInput.type = 'text';
  searchInput.className = 'session-detail-search-input';
  searchInput.placeholder = 'Search (Ctrl+F)';
  searchInput.setAttribute('aria-label', 'Search the session detail');

  const searchCount = document.createElement('span');
  searchCount.className = 'session-detail-search-count';
  searchCount.textContent = '';

  const prevBtn = document.createElement('button');
  prevBtn.type = 'button';
  prevBtn.className = 'session-detail-search-btn';
  prevBtn.title = 'Previous match (Shift+Enter)';
  prevBtn.setAttribute('aria-label', 'Previous match');
  prevBtn.textContent = '\u25B2';

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'session-detail-search-btn';
  nextBtn.title = 'Next match (Enter)';
  nextBtn.setAttribute('aria-label', 'Next match');
  nextBtn.textContent = '\u25BC';

  // Search arrows LEFT of the box, in their own group.
  searchNavWrap.appendChild(prevBtn);
  searchNavWrap.appendChild(nextBtn);
  header.appendChild(searchNavWrap);

  // The box and its counter, followed by the SESSION arrows that used to sit
  // left of the box.
  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(searchCount);
  searchWrap.appendChild(prevSessionBtn);
  searchWrap.appendChild(nextSessionBtn);
  header.appendChild(searchWrap);

  // ------------------------------------------------------------ collapse all
  // Folds every conversation of the session at once; once nothing is left
  // open it turns into an 'expand all' control.
  const collapseAllBtn = document.createElement('button');
  collapseAllBtn.type = 'button';
  collapseAllBtn.className = 'session-detail-fold-all';
  collapseAllBtn.title = 'Collapse all conversations';
  collapseAllBtn.setAttribute('aria-label', 'Collapse all conversations');
  setButtonIcon(collapseAllBtn, CHEVRON_ALL_UP_SVG);
  collapseAllBtn.disabled = true;
  header.appendChild(collapseAllBtn);

  // ---------------------------------------------------------------- close
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'session-detail-close';
  closeBtn.title = 'Close (Escape)';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '\u00D7';
  header.appendChild(closeBtn);

  dialog.appendChild(header);

  // ---------------------------------------------------------------- body
  const body = document.createElement('div');
  body.className = 'session-detail-body';
  dialog.appendChild(body);

  const note = document.createElement('div');
  note.className = 'session-detail-note';
  note.textContent = 'Loading session...';
  body.appendChild(note);

  // ---------------------------------------------------------- fold state
  // Every conversation drawn into the body, in stored order, so the header
  // button can fold them all and the search can unfold the one it hits.
  const sections: ConversationSection[] = [];

  /**
   * Refresh the header button for the current fold state.
   *
   * The button is disabled while nothing is drawn, folds everything while at
   * least one conversation is open, and unfolds everything once all of them
   * are closed - so a single control covers both directions.
   */
  const syncCollapseAll = (): void => {
    if (sections.length === 0) {
      collapseAllBtn.disabled = true;
      collapseAllBtn.title = 'Collapse all conversations';
      collapseAllBtn.setAttribute('aria-label', 'Collapse all conversations');
      setButtonIcon(collapseAllBtn, CHEVRON_ALL_UP_SVG);
      return;
    }

    const allCollapsed = sections.every((section) => section.collapsed);
    collapseAllBtn.disabled = false;
    const label = allCollapsed ? 'Expand all conversations' : 'Collapse all conversations';
    collapseAllBtn.title = label;
    collapseAllBtn.setAttribute('aria-label', label);
    collapseAllBtn.setAttribute('aria-pressed', allCollapsed ? 'true' : 'false');
    setButtonIcon(collapseAllBtn, allCollapsed ? CHEVRON_ALL_DOWN_SVG : CHEVRON_ALL_UP_SVG);
  };

  collapseAllBtn.addEventListener('click', () => {
    if (sections.length === 0) {
      return;
    }
    // Fold everything unless every conversation is already folded, in which
    // case the same control unfolds them all again.
    const target = !sections.every((section) => section.collapsed);
    for (const section of sections) {
      setConversationCollapsed(section, target);
    }
    syncCollapseAll();
  });

  // ------------------------------------------------------------ search state
  // Every searchable block, with its ORIGINAL (unhighlighted) text, so a new
  // query can be applied over the untouched text instead of stacking marks.
  const blocks: { el: HTMLElement; text: string }[] = [];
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
      mark.classList.remove('session-detail-mark-current');
    }
    if (markIndex < 0 || markIndex >= marks.length) {
      return;
    }
    const mark = marks[markIndex];
    mark.classList.add('session-detail-mark-current');
    // A hit inside a folded conversation cannot be seen: unfold the section it
    // belongs to first, so the scroll below actually lands on the match.
    const folded = mark.closest('.session-detail-cvs-collapsed');
    if (folded) {
      const owner = sections.find((section) => section.section === folded);
      if (owner) {
        setConversationCollapsed(owner, false);
        syncCollapseAll();
      }
    }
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
          mark.className = 'session-detail-mark';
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

  // ------------------------------------------------------------- dismissal
  const requestClose = (): void => closeSessionDetail();
  closeBtn.addEventListener('click', requestClose);

  // A click on the BACKDROP closes; a click inside the dialog does not, which
  // is what keeps a text selection from dismissing the dialog under the mouse.
  overlay.addEventListener('mousedown', (event) => {
    if (event.target === overlay) {
      requestClose();
    }
  });

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      requestClose();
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
  searchInput.focus();

  // ----------------------------------------------------------------- load
  void (async () => {
    let session: StoredSession | undefined;
    try {
      const result = await bridge.readSession(modelName, sessionId, fromFile);
      if (!result.ok || !result.session) {
        note.textContent = `Failed to read session: ${result.error ?? 'unknown error'}`;
        return;
      }
      session = result.session;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      note.textContent = `Failed to read session: ${reason}`;
      return;
    }

    // The dialog may have been closed while the read was in flight.
    if (openOverlay !== overlay) {
      return;
    }

    body.textContent = '';
    subtitle.textContent = `${sessionId} \u00B7 ${formatTimestamp(session.timestamp)}`;
    renderSession(body, session, blocks, sections, syncCollapseAll);

    // Keep whatever the user already typed, now applied over the real text.
    if (searchInput.value.length > 0) {
      applySearch(searchInput.value);
    }
  })();
}

/**
 * Draw the conversations of `session` into `body`.
 *
 * Turns are drawn in stored order and each turn as its REQUEST followed by its
 * messages in array order - the two halves the dialog is meant to show. The
 * response content is skipped on purpose (see the module comment). Every
 * rendered text is registered in `blocks` so the search can highlight it.
 */
function renderSession(
  body: HTMLElement,
  session: StoredSession,
  blocks: { el: HTMLElement; text: string }[],
  sections: ConversationSection[],
  syncCollapseAll: () => void
): void {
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

    const section = document.createElement('section');
    section.className = 'session-detail-cvs';

    // The conversation bar: a chevron that folds this conversation, then the
    // heading that names it. Folded, only the bar stays visible.
    const bar = document.createElement('div');
    bar.className = 'session-detail-cvs-bar';

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'session-detail-cvs-toggle';
    bar.appendChild(toggle);

    const heading = document.createElement('div');
    heading.className = 'session-detail-cvs-title';
    heading.textContent = `${cvs.cvsId} \u00B7 ${cvs.turns.length} turn(s)`;
    bar.appendChild(heading);

    section.appendChild(bar);

    // Every turn lives under this wrapper, which is what gets hidden.
    const turns = document.createElement('div');
    turns.className = 'session-detail-cvs-turns';
    section.appendChild(turns);

    for (const turn of cvs.turns) {
      turns.appendChild(buildTurn(turn, session.sessionId, cvs.cvsId, blocks, turnEntries));
      turnCount += 1;
    }

    const entry: ConversationSection = {
      section: section,
      body: turns,
      toggle: toggle,
      cvsId: cvs.cvsId,
      collapsed: false,
    };
    toggle.addEventListener('click', () => {
      setConversationCollapsed(entry, !entry.collapsed);
      syncCollapseAll();
    });
    // Paint the initial (expanded) state so the chevron and labels are set.
    setConversationCollapsed(entry, false);
    sections.push(entry);

    body.appendChild(section);
  }

  // Nothing is folded yet, but the header button is enabled and synced now.
  syncCollapseAll();

  if (turnCount === 0) {
    const note = document.createElement('div');
    note.className = 'session-detail-note';
    note.textContent = 'This session has no turns recorded.';
    body.appendChild(note);
  }
}

/**
 * Build one turn: its request, then every message in array order.
 *
 * `blocks` receives each rendered text element together with its clipped text,
 * which is what the search re-renders with highlights.
 *
 * The wrap carries the turn's message id in `data-msg-id`, the way a session
 * row carries `data-session-id`, so it can be traced back to the stored turn.
 * Hovering it also reveals a 'details' button that opens the full turn dialog
 * (see src/turnDetail.ts), which draws every field without clipping.
 */
function buildTurn(
  turn: StoredTurn,
  sessionId: string,
  cvsId: string,
  blocks: { el: HTMLElement; text: string }[],
  turns: TurnDetailEntry[]
): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'session-detail-turn';
  // The turn's message id travels in the markup, like a session row's
  // data-session-id, so the wrap can be traced back to the stored turn.
  wrap.dataset.msgId = turn.msgId;

  const from = (turn.request ? turn.request.from : '') ?? '';
  const requestText = turn.request ? turn.request.content : '';
  wrap.appendChild(
    buildBlock(from === 'user' ? 'You' : 'Auto', requestText, 'request', blocks)
  );

  const messages = turn.messages ?? [];
  for (const protocol of messages) {
    const text = messageText(protocol);
    if (text.length === 0) {
      continue;
    }
    const label = typeof protocol.format === 'string' && protocol.format.length > 0 ? protocol.format : 'message';
    wrap.appendChild(buildBlock(label, text, 'message', blocks));
  }

  // The response half is not drawn here, so hovering the turn is how it is
  // inspected - the same panel the session list shows.
  attachTurnTooltip(wrap, turn);
  // Hovering the wrap also reveals a 'details' button in its top-right corner.
  // It opens the full turn dialog, which draws every field without clipping; the
  // session dialog closes first, so only ONE modal is ever on screen.
  attachTurnDetailButton(wrap, {
    turn: turn,
    sessionId: sessionId,
    cvsId: cvsId,
    turns: turns,
    onBeforeOpen: () => closeSessionDetail(),
  });
  return wrap;
}

/**
 * Reveal the turn's action json while the pointer is over the turn.
 *
 * The response half of a turn is the raw model output the agent parsed, which
 * this dialog deliberately does not draw - it is a machine payload, not text to
 * read. Hovering the turn is therefore how it is inspected: the content is read
 * ONCE here and handed to the shared panel in src/hoverTip.ts, which is the same
 * component the session list and the chat log's 'exec_action' bubbles use, so
 * the json reads identically everywhere (and the pointer can travel onto the
 * panel to read, highlight and copy it).
 *
 * Unlike the session list, no title-parking callbacks are passed: those exist
 * because a list row parks its native session-id title while the panel is up,
 * whereas a turn drawn here carries no native title to fight with.
 */
function attachTurnTooltip(wrap: HTMLElement, turn: StoredTurn): void {
  const text = turn.response ? turn.response.content : '';
  if (text.trim().length === 0) {
    return;
  }

  attachHoverTip(wrap, () => actionTipRows(text, DETAIL_TEXT_LIMIT));
}

/**
 * Build one labelled, clipped, selectable text block.
 *
 * The text is written with textContent, never innerHTML, so a message
 * containing '<' or '&' is shown verbatim instead of being parsed as markup.
 */
function buildBlock(
  label: string,
  text: string,
  kind: 'request' | 'message',
  blocks: { el: HTMLElement; text: string }[]
): HTMLElement {
  const block = document.createElement('div');
  block.className = `session-detail-block session-detail-block-${kind}`;

  const tag = document.createElement('div');
  tag.className = 'session-detail-block-label';
  tag.textContent = label;

  const value = document.createElement('div');
  value.className = 'session-detail-block-text';
  const clipped = clipText(text.length > 0 ? text : '(no content)');
  value.textContent = clipped;

  block.appendChild(tag);
  block.appendChild(value);

  blocks.push({ el: value, text: clipped });
  return block;
}
