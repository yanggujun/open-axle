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
 * Presentation lives in src/turnDetail.css (.turn-detail-*).
 */

import './turnDetail.css';
import { hideHoverTip } from './hoverTip';
import type { StoredProtocol, StoredTurn } from './preload';

/** What the dialog needs to open. */
export interface TurnDetailOptions {
  /** The turn to draw. */
  turn: StoredTurn;
  /** Id of the session the turn belongs to, shown as metadata. */
  sessionId?: string;
  /** Conversation the turn belongs to, shown as metadata. */
  cvsId?: string;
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

  const { turn, sessionId, cvsId } = options;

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
  renderTurn(body, turn, sessionId, cvsId);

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
 */
function renderTurn(
  body: HTMLElement,
  turn: StoredTurn,
  sessionId: string | undefined,
  cvsId: string | undefined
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
  request.appendChild(buildTextBlock('content', requestText, 'request'));

  // Attachments are carried by the STORED turn, but the renderer-side mirror
  // narrows the request to its content and origin, so they are read from the
  // raw object instead of the declared type.
  for (const attachment of readAttachments(turn)) {
    const block = buildTextBlock(`attachment (${attachment.format || 'unknown format'})`, attachment.content, 'request');
    request.appendChild(block);
  }
  body.appendChild(request);

  // --------------------------------------------------------- response
  const response = buildSection('Response');
  const responseHalf = turn.response;
  response.appendChild(buildMetaRow('resp id', responseHalf && responseHalf.respId ? responseHalf.respId : '(none)'));
  response.appendChild(buildTextBlock('content', responseHalf ? responseHalf.content : '', 'response'));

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
      messageSection.appendChild(buildMessage(protocol, index));
    });
  }
  body.appendChild(messageSection);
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
 * says so rather than leaving an unexplained empty box.
 */
function buildTextBlock(label: string, text: string, kind: 'request' | 'response' | 'message'): HTMLElement {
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
function buildMessage(protocol: StoredProtocol, index: number): HTMLElement {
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
    item.appendChild(buildTextBlock('message', protocol.message, 'message'));
  }
  if (typeof protocol.content === 'string' && protocol.content.length > 0) {
    item.appendChild(buildTextBlock('content', protocol.content, 'message'));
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
