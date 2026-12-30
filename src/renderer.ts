import 'highlight.js/styles/github.css'
import './styles.css';
import './workingDir.css';
import './attachment.css';
import type { TokenUsage, TokenUsageSnapshot } from './common/token';
import './skillConfig.css';
import {
  createPrevRespIdState,
  registerPrevRespId,
  disposePrevRespId,
  clearPrevRespId,
  clearAllPrevRespIds,
  renderAttachments,
  hidePrevRespMenu,
} from './attachment';
// The markdown-it configuration lives in src/markdown.ts so the chat log and
// the view space's markdown tab render identically (see renderMarkdown below).
import { renderMarkdownHtml } from './markdown';
import { openFolderChooser } from './workingDir';
import type { RemoteServer } from './workingDir';
import { FullSkillConfig, WorkingDir, WorkingDirHistory } from './common/common';
// Message ids: shared with the main process through a dependency-free module
// (common.ts pulls in fs/ssh2, so ./common/id is the reliable import here).
import { generateMessageId } from './common/id';
import {
  registerRightTab,
  openRightTab,
  refreshRightTab,
  initRightWorkspace,
  handleRightWorkspaceResize,
  collapseRightWorkspace,
  expandRightWorkspace,
  isRightTabVisible,
  type RightWorkspaceApi,
} from './rightWorkspace';
// The Ctrl+P quick search popup shown on the main screen when neither the view
// space nor the Files tab is expanded.
import { openQuickSearch, isQuickSearchOpen } from './quickSearch';
import { LOGS_TAB_ID, buildLogView } from './logView';
import { FILES_TAB_ID, buildFilesView, refreshFiles, highlightFile, setFilesModelName, setFilesChangeDirHandler, setFilesSetDirHandler, setFilesInsertToChatHandler, setFilesCmdOpenHandler, setFilesCmdCloseHandler, setFilesCmdLineOpen, getFilesHighlightedFolder, enterFilesTabSearch, openFileAtPath } from './filesTab';
import { SESSIONS_TAB_ID, buildSessionsView, setSessionsModelName } from './sessionsTab';
import { attachHoverTip, textTipRows } from './hoverTip';
import {
  setViewSpaceModelName,
  closeViewSpace,
  destroyCmdTabs,
  openCmdViewSpace,
  closeCmdView,
  onCmdViewStateChange,
  setViewSpaceWorkingDirProvider,
  enterViewSpaceSearch,
  setViewSpaceSearchResultHighlight
} from './viewSpace';
import {
  createAttachmentState,
  registerAttachment,
  disposeAttachment,
  clearAllAttachments,
  clearPastedImages,
  setActiveModelName,
  handleImagePaste,
  handleImageDrop,
  handleImagePathDrop,
  isFilesImageDrag,
  type AttachmentState,
  type PastedImage,
} from './attachment';
import { renderDiffInto } from './diffView';
import { createTokenUsageControl } from './tokenUsage';

import { UP_ARROW_SVG, DOWN_ARROW_SVG, DOUBLE_UP_ARROW_SVG, SEND_ARROW_SVG, STOP_SVG, ICON_SKILLS, ICON_RELOAD, ICON_CLEAR, ICON_COLLAPSE_ALL, SCROLL_FIRST_ARROW_SVG, SCROLL_LAST_ARROW_SVG, appIconDataUrl, ICON_SETTINGS, PLUS_ICON_SVG } from './icons';
import { openSkillConfigDialog } from './skillConfig';
/**
 * Destination for a 'Save' action taken from the chat log or an image preview:
 * the folder pointed at by the HIGHLIGHT in the Files tab, expressed the way the
 * main process parses paths.
 *
 * A highlighted FOLDER means that folder. A highlighted FILE means the folder
 * that CONTAINS it - the user has already pointed at where the file lives, so
 * requiring a folder row to be selected separately only made the button ignore
 * the highlight (see getFilesHighlightedFolder in src/filesTab.ts).
 *
 * Returns undefined when nothing is highlighted, which leaves the save handlers
 * using the agent's working directory exactly as before. The `only` filter lets
 * the image flow ask for a LOCAL folder, because saving an image over SFTP is
 * not supported: a remote highlight then simply falls back.
 */
function highlightedSaveTarget(only?: 'local' | 'remote'): string | undefined {
  const folder = getFilesHighlightedFolder();
  if (!folder) return undefined;
  if (only === 'local' && folder.remote) return undefined;
  if (only === 'remote' && !folder.remote) return undefined;
  // Remote folders must carry the ssh:// prefix the main parser expects.
  return folder.remote ? 'ssh://' + (folder.server || '') + folder.path : folder.path;
}

// The renderer runs sandboxed (contextIsolation: true, nodeIntegration: false).
// It must NOT import Node core modules (fs) or main-only Electron APIs.
// All heavy lifting lives in the MAIN process via the window.axle bridge.

/** Shape of a configured LLM model. Must match src/core/llm.ts. */
interface ModelConfig {
  name: string;
  url: string;
  key: string;
  model: string;
  skillsFolder: string;
  responses?: boolean;
  active?: boolean;
  workingDir?: string;
}

/** Broadcast payload forwarded from the main process (includes modelName). */
interface AxleBroadcast {
  /**
   * Conduit Protocol `id`: the uuid of the message that produced this
   * broadcast, stamped onto the bubble as `data-message-id`. Empty for
   * non-conversational messages (e.g. the 'running' / 'idle' state).
   */
  id?: string;
  message: string;
  format?: string;
  modelName?: string;
  /**
   * Optional sidecar payload carried by the main process (the conduit Protocol
   * `content`). For image/file results this holds a ready-to-embed `data:` URI
   * (e.g. `data:image/svg+xml;base64,...`) so the renderer can display the
   * image directly instead of guessing its media type.
   */
  content?: string;
  /**
   * Conduit Protocol `signal`. 'persistable' messages offer hover buttons that
   * save them into the working directory or into its `.axle/skills` folder.
   */
  signal?: string;
  /**
   * Conduit Protocol `misc` metadata. For a `format === 'diff'` message (a
   * successful `change_file` operation) this carries `origin` — the file text
   * BEFORE the change — and `new` — the file text AFTER the change — so the
   * chat log can render a side-by-side diff view of the two.
   */
  misc?: Record<string, string>;
}

declare global {
  interface Window {
    axle: {
      getModels(): Promise<ModelConfig[]>;
      getActiveModels(): Promise<ModelConfig[]>;
      /** Create a new model and persist it to .llm.config. */
      addModel(model: ModelConfig): Promise<ModelConfig[]>;
      /**
       * Update an EXISTING model. The name is the immutable key: it selects the
       * entry and can never be changed, so only the remaining settings are
       * applied.
       */
      updateModel(modelName: string, patch: Partial<ModelConfig>): Promise<ModelConfig[]>;
      /**
       * List the models the given Base URL exposes (OpenAI-compatible
       * /v1/models), authenticated with the supplied API key.
       */
      listModels(baseUrl: string, apiKey: string): Promise<{ ok: boolean; models: string[]; error?: string }>;
      /** Toggle a model's active (open) flag. */
      setModelActive(modelName: string, active: boolean): Promise<boolean>;
      /**
       * Open an http(s) URL in the operating system's default browser. Used
       * for links inside chat messages so a click never navigates the app
       * window. Only http/https is accepted; anything else is refused.
       */
      openExternal(url: string): Promise<boolean>;

      talk(text: string, modelName?: string, attachments?: { format: string; content: string }[], prevRespId?: string, messageId?: string): Promise<void>;
      /** Delete one request/response pair, addressed by its message id. */
      deleteMessage(messageId: string, modelName?: string): Promise<boolean>;
      /** Token-usage snapshot of the model's agent (odometer tooltip). */
      getTokenUsage(modelName?: string): Promise<TokenUsageSnapshot>;
      saveImage(dataUrl: string, modelName?: string, fileName?: string, targetDir?: string): Promise<{ ok: boolean; path?: string; fileName?: string; error?: string }>;
      savePromptFile(content: string, modelName?: string, fileName?: string, asSkill?: boolean, targetDir?: string): Promise<{ ok: boolean; path?: string; fileName?: string; error?: string }>;
      switchAgent(modelName: string): Promise<boolean>;
      getSkills(modelName?: string): Promise<string>;
      reload(modelName?: string): Promise<void>;
      clear(modelName?: string): Promise<void>;
      cd(dir: string, modelName?: string): Promise<boolean>;
      stop(modelName?: string): Promise<boolean>;
      validateDir(dir: string): Promise<boolean>;
      getDefaultDir(): Promise<string>;
      listDir(dir: string): Promise<string[]>;
      listEntries(dir: string): Promise<{ name: string; type: 'file' | 'folder' }[]>;
      listRemoteDir(serverName: string, remotePath?: string): Promise<{ path: string; dirs: string[]; error: string }>;
      getRemoteServers(): Promise<RemoteServer[]>;
      getSkillConfigs(): Promise<FullSkillConfig>;
      saveSkillConfigs(config: FullSkillConfig): Promise<{ ok: boolean; error?: string }>;
      getWorkingDir(modelName: string): Promise<string>;
      setWorkingDir(dir: string, modelName: string): Promise<boolean>;
      onBroadcast(cb: (data: AxleBroadcast) => void): () => void;
      getWorkingDirInfo(modelName: string): Promise<WorkingDir>;
      getWorkingDirHistory(modelName?: string): Promise<WorkingDirHistory>;
    };
    /**
     * Images pasted into the active chat box, as base64 payloads ready to be
     * sent. Read-only view over the renderer's pending-attachment state; the
     * send/IPC wiring is intentionally left for a later step.
     */
    readonly pastedImages: PastedImage[];
  }
}

/**
 * Strip the 'drop-hover' highlight from EVERY chat box at once.
 *
 * A drag ends with a drop OR with dragend on the SOURCE (dropped outside, or
 * cancelled with Escape). Listening at the document covers both, including a
 * drop some handler consumed - so no gesture can leave the highlight behind.
 * Registered ONCE for the module's lifetime on purpose: the chat box builder
 * runs again for every rebuilt panel, and a listener per panel would stack.
 */
function clearAllDropHover(): void {
  for (const el of Array.from(document.querySelectorAll('.input-area.drop-hover'))) {
    el.classList.remove('drop-hover');
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('drop', clearAllDropHover, true);
  document.addEventListener('dragend', clearAllDropHover, true);
}

// ---- Static (shell) DOM element references ----
// Only the tab bar and the workspaces container are static now. Both model
// workspaces AND the add-LLM config panel are built dynamically at runtime.
const tabBar = document.getElementById('tab-bar') as HTMLElement;
const workspaces = document.getElementById('workspaces') as HTMLElement;

/**
 * All DOM elements that make up ONE model's isolated workspace panel.
 * Each model owns its own set of these; nothing is shared between tabs.
 */
interface Workspace {
  panel: HTMLElement;
  chatLog: HTMLElement;
  messageInput: HTMLTextAreaElement;
  dirLabel: HTMLElement;
  /**
   * True while this model's continuous task loop is running. While true the
   * Send button shows 'Stop' (light orange) and the Enter key is ignored.
   */
  isRunning: boolean;
  btnSend: HTMLButtonElement;
  /** Images pasted into this model's chat box, awaiting send. */
  attachments: AttachmentState;
  /**
   * Floating up-arrow button in the bottom-right corner of the chat window.
   * It is shown once a state broadcast is received. Each click jumps to
   * the NEWEST user message and then one user message further up.
   */
  scrollToUserBtn: HTMLButtonElement;
  /**
   * Floating down-arrow button, the mirror of scrollToUserBtn: it walks the
   * user's messages in the opposite direction (oldest first). Shown and hidden
   * together with the up arrow.
   */
  scrollToUserDownBtn: HTMLButtonElement;
  /**
   * Floating button that jumps STRAIGHT to the FIRST message on screen.
   *
   * Unlike the up/down pair, which WALK the USER's messages one at a time, these
   * two move to an end of the whole conversation - assistant replies, tool output
   * and errors included - in one click. They are shown and hidden together with
   * the pair.
   */
  scrollToFirstMsgBtn: HTMLButtonElement;
  /** Floating button that jumps STRAIGHT to the LAST message on screen. */
  scrollToLastMsgBtn: HTMLButtonElement;
  /**
   * Index of the user message the floating arrows are currently sitting on,
   * or -1 when no message has been visited since the walk was reset.
   *
   * ONE cursor shared by both arrows: the up arrow steps toward older
   * messages, the down arrow toward newer ones. Because they move the same
   * cursor, pressing up a few times and then down retraces exactly the same
   * messages in the same order (two independent counters would instead send
   * the down arrow to the opposite end of the log).
   */
  userJumpIndex: number;
  /**
   * Enable/disable every control in the input-tools row (attachments, token
   * usage, previous response id, skills, reload, collapse-all, clear).
   *
   * While this model's task loop is RUNNING the whole row is locked: those
   * actions all act on the conversation the agent is currently mutating, so
   * they must not be reachable until the loop reports 'idle'. The lock is
   * applied ON TOP of each button's own rule (the paperclip is also disabled
   * while nothing is pasted, the previous-response-id control also depends on
   * whether the model uses the Responses API), so unlocking restores each
   * button's normal state instead of blindly enabling all of them.
   */
  setToolsDisabled: (disabled: boolean) => void;
}

// ---- UI state ----
let models: ModelConfig[] = [];
// Full list of ALL configured models (including inactive/closed ones). Used to
// build the reopen menu on the '+' Add tab.
let allModels: ModelConfig[] = [];
let currentModelName: string | null = null;

// Per-model workspace panels. Keyed by model name. Each panel keeps its own
// DOM (and therefore its own chat history), so no shared buffering is needed.
const workspaceMap = new Map<string, Workspace>();

/**
 * Empty ONE model's rendered chat log.
 *
 * The single home of the on-screen half of 'Clear the chat log': wiping the
 * bubbles, the floating jump buttons and any bubble still queued for reveal,
 * then nudging the Sessions tab so it re-lists the (now fresh) live session.
 * The Clear button pairs it with `window.axle.clear()`, and a NEW LLM
 * CONFIGURATION saved from the edit dialog calls it too, because the main
 * process clears and rebuilds that model's agent - so the backend history is
 * reset either way and the screen has to match.
 */
function clearChatLogView(ws: Workspace): void {
  // The log is emptied, so the floating jump button (which needs at least one
  // user message) and every collapse toggle disappear with it.
  hideScrollToUser(ws);
  // A bubble may still be waiting for its turn in the reveal queue; never
  // drop it unseen.
  flushMessageReveal(ws.chatLog);
  ws.chatLog.innerHTML = '';
  // The live session starts over, so a Sessions tab left on screen would
  // otherwise still list the pre-clear snapshot. refreshRightTab routes to
  // the tab's refresh(), which reloads ONLY while that tab is visible - so
  // this is a no-op when another dock tab (or no tab) is active.
  refreshRightTab(SESSIONS_TAB_ID);
}

/**
 * Render markdown for the chat log.
 *
 * The markdown-it instance, its options and its table renderer rules live in
 * src/markdown.ts, shared with the view space's markdown tab, so a README
 * previewed there and the same text pasted into the chat cannot drift apart.
 * The name and signature are kept so no caller changes.
 */
function renderMarkdown(text: string): string {
  return renderMarkdownHtml(text);
}

function formatBody(text: string, format = ''): string {
  return renderMarkdown(text);
}

/**
 * Singleton full-screen overlay used to view a chat-log image at its ORIGINAL
 * size (no scaling constraints). It is created lazily on first use and reused
 * afterwards. Clicking anywhere on the overlay, or pressing Escape, dismisses
 * it.
 */
let imageOverlay: HTMLDivElement | null = null;

function showImageOverlay(src: string, alt = ''): void {
  if (!imageOverlay) {
    imageOverlay = document.createElement('div');
    imageOverlay.className = 'image-overlay hidden';

    const big = document.createElement('img');
    big.className = 'image-overlay-img';
    imageOverlay.appendChild(big);

    // Any click on the overlay dismisses it (the image itself included).
    imageOverlay.addEventListener('click', () => {
      imageOverlay?.classList.add('hidden');
    });

    // Escape also dismisses the overlay.
    document.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key === 'Escape' && imageOverlay) {
        imageOverlay.classList.add('hidden');
      }
    });

    document.body.appendChild(imageOverlay);
  }

  const big = imageOverlay.querySelector('.image-overlay-img') as HTMLImageElement;
  big.src = src;
  big.alt = alt;
  big.title = alt;
  imageOverlay.classList.remove('hidden');
}

/**
 * Reveal cadence for chat messages that arrive TOGETHER.
 *
 * One model turn often produces several bubbles in a single burst (text, a
 * diff, an image, a reasoning note). Appending them all synchronously made them
 * appear at the same instant, so a burst read as one wall of text. Instead the
 * bubbles are still APPENDED at once -- DOM order, log scroll height,
 * `lastElementChild` and the user-message scans stay exactly as before -- but a
 * bubble can be appended and still be INVISIBLE: a bubble that has to wait
 * carries .message-pending (see styles.css), which hides it without touching
 * layout, and is uncovered MESSAGE_REVEAL_STAGGER_MS after the previous one so
 * the existing pop animation plays. A burst therefore arrives as a short
 * ripple of bubbles instead of a single frame.
 *
 * The cadence is measured against the time of the LAST reveal rather than
 * relying on a chain of timers alone: a message that arrives long after the
 * previous one (the normal, unrelated case) is still shown immediately, and
 * only arrivals inside the stagger window are held back.
 *
 * 260ms is tuned against the 560ms bubble-pop animation in styles.css: each
 * bubble gets a good quarter-second to establish its rise before the next one
 * starts, so a burst reads as a smooth ripple. The two durations deliberately
 * OVERLAP -- waiting for each animation to finish before starting the next
 * would make a long reply crawl in.
 */
const MESSAGE_REVEAL_STAGGER_MS = 260;

interface MessageRevealQueue {
  /** Bubbles that are already in the log but still hidden, in arrival order. */
  waiting: HTMLElement[];
  /** Timer that reveals the next one, or null when none is armed. */
  timer: number | null;
  /** performance.now() of the last reveal, for the stagger measurement. */
  lastRevealAt: number;
}

const messageRevealQueues = new Map<HTMLElement, MessageRevealQueue>();

/** True when the OS asks for reduced motion: bubbles then appear at once. */
function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function messageRevealQueueOf(log: HTMLElement): MessageRevealQueue {
  let q = messageRevealQueues.get(log);
  if (!q) {
    q = { waiting: [], timer: null, lastRevealAt: -Infinity };
    messageRevealQueues.set(log, q);
  }
  return q;
}

/**
 * Show one queued bubble: drop the hiding class, play the pop, follow it with
 * the scroll. The animation class is removed again on animationend, so nothing
 * replays the animation later. Under reduce-motion the class is skipped and the
 * bubble simply appears.
 */
function revealMessage(log: HTMLElement, el: HTMLElement): void {
  el.classList.remove('message-pending');

  if (!prefersReducedMotion()) {
    el.classList.add('message-pop');
    el.addEventListener(
      'animationend',
      () => el.classList.remove('message-pop'),
      { once: true }
    );
  }

  messageRevealQueueOf(log).lastRevealAt = performance.now();
  log.scrollTop = log.scrollHeight;
}

/** Arm the timer that reveals the next queued bubble, honouring the cadence. */
function pumpMessageReveal(log: HTMLElement): void {
  const q = messageRevealQueueOf(log);
  if (q.timer !== null || q.waiting.length === 0) return;

  // Wait only for the REST of the stagger: the bubbles of one burst are
  // appended in the same tick, so the first one was revealed just now.
  const elapsed = performance.now() - q.lastRevealAt;
  const delay = Math.max(0, MESSAGE_REVEAL_STAGGER_MS - elapsed);

  q.timer = window.setTimeout(() => {
    q.timer = null;
    const next = q.waiting.shift();
    if (!next) return;
    revealMessage(log, next);
    pumpMessageReveal(log);
  }, delay);
}

/**
 * Append `el` to the chat log and give it its turn on screen.
 *
 * `showNow` forces an immediate reveal; the chat log passes it for the user's
 * OWN message, which must never be held back (the send path also reads
 * `log.lastElementChild` straight after this call).
 *
 * The element always enters the DOM immediately -- only its VISIBILITY may be
 * delayed -- so `lastElementChild`, the user-message scans and the measured log
 * height stay correct at every moment.
 */
function enqueueMessage(log: HTMLElement, el: HTMLElement, showNow = false): void {
  log.appendChild(el);

  if (showNow || prefersReducedMotion()) {
    revealMessage(log, el);
    return;
  }

  const q = messageRevealQueueOf(log);
  const idle = q.waiting.length === 0 && q.timer === null;

  // A bubble that arrives on its own -- or the first of a burst -- is shown at
  // once: the cadence may not be needed at all, and holding back a lone message
  // would only make the log feel laggy.
  if (idle && performance.now() - q.lastRevealAt >= MESSAGE_REVEAL_STAGGER_MS) {
    revealMessage(log, el);
    return;
  }

  // Part of a burst: park it invisible and let the pump feed it its turn.
  el.classList.add('message-pending');
  q.waiting.push(el);
  pumpMessageReveal(log);
}

/**
 * Reveal every waiting bubble right now and stop the cadence. Used when the log
 * is about to be emptied: a bubble that is still hidden must never outlive the
 * Clear it was queued behind.
 */
function flushMessageReveal(log: HTMLElement): void {
  const q = messageRevealQueues.get(log);
  if (!q) return;
  if (q.timer !== null) {
    window.clearTimeout(q.timer);
    q.timer = null;
  }
  const waiting = q.waiting;
  q.waiting = [];
  for (const el of waiting) revealMessage(log, el);
  // The burst is over: the next message must appear without any delay.
  q.lastRevealAt = -Infinity;
}

/**
 * Drop all state for a log that is going away (its panel was removed), so the
 * Map cannot keep a detached chat log alive.
 */
function forgetMessageReveal(log: HTMLElement): void {
  const q = messageRevealQueues.get(log);
  if (!q) return;
  if (q.timer !== null) window.clearTimeout(q.timer);
  messageRevealQueues.delete(log);
}

/**
 * Reveal the full command of an 'exec_action' bubble while the pointer is over
 * it, or focus is inside it.
 *
 * The panel itself lives in src/hoverTip.ts, shared with the session turn
 * tooltip in sessionsTab.ts so the two look and behave identically: it is
 * interactive while shown, which lets the pointer travel onto it to read,
 * highlight and copy the command, and a live selection keeps it on screen.
 * `textTipRows` splits the one-property-per-line content into a quiet name and
 * a bold value, which a single textContent dump could not style.
 */
function attachExecActionTooltip(msgDiv: HTMLElement, text: string): void {
  attachHoverTip(msgDiv, () => textTipRows(text));
}

function renderMessageInto(
  log: HTMLElement,
  type: string,
  text: string,
  format = '',
  signal = '',
  modelName?: string,
  misc?: Record<string, string>,
  messageId = ''
): void {
  const msgDiv = document.createElement('div');
  msgDiv.className = `message ${type}${format === 'reasoning' ? ' reasoning' : ''}${format === 'diff' ? ' diff' : ''}${format === 'exec_action' ? ' exec-action' : ''}`;
  // The id travels with the bubble as a data attribute: it ties the rendered
  // message back to the turn (and the conversation-history entry) that
  // produced it. Non-conversational messages have no id and get none.
  if (messageId) {
    msgDiv.dataset.messageId = messageId;
  }
  // An 'exec_action' bubble keeps a one-line caption ('Executing <action>') and
  // hides the full name/value command behind a STYLED tooltip, revealed on
  // hover (see attachExecActionTooltip). The payload already had each value
  // capped at 300 characters and marked with a trailing '...' by the agent, so
  // no truncation happens here.
  //
  // The text is captured into a LOCAL now, before the innerHTML assignment a
  // few lines below: that assignment replaces every child of the bubble, so a
  // node attached beforehand would simply disappear.
  const execActionTooltip =
    format === 'exec_action' && typeof misc?.content === 'string' ? misc.content : '';
  const time = new Date().toLocaleTimeString();

  // A 'diff' message (a successful change_file operation) carries the file
  // text BEFORE the change in `misc.origin` and AFTER the change in
  // `misc.new`, plus the path that was written in `misc.path`. In that case the
  // body is left EMPTY here and filled below by the side-by-side diff renderer;
  // every other message keeps the usual (markdown) body.
  const diffOrigin = misc?.origin;
  const diffNew = misc?.new;
  const diffPath = misc?.path;
  const hasDiff =
    format === 'diff' && typeof diffOrigin === 'string' && typeof diffNew === 'string';

  msgDiv.innerHTML = `
    <div class="message-header">
      <span class="time">${time}</span>
    </div>
    <div class="message-divider"></div>
    <div class="message-body">${hasDiff ? '' : text ? formatBody(text, format) : ''}</div>
  `;
  // The bubble enters the log NOW but may be revealed a moment later, so that
  // the several messages of one turn pop in one after another (see
  // enqueueMessage). The user's own message is always shown immediately: the
  // send path reads `log.lastElementChild` right after this call.
  enqueueMessage(log, msgDiv, type === 'user');

  // An 'exec_action' bubble shows only its caption in the body; the full
  // name/value command is revealed by a styled tooltip on hover (or keyboard
  // focus). Ordinary messages carry no tooltip text and are left alone.
  if (execActionTooltip) {
    attachExecActionTooltip(msgDiv, execActionTooltip);
  }

  // NOTE: the pair DELETE button is deliberately NOT attached here. Like the
  // collapse toggle it only becomes available once the turn is finished (the
  // state branch of handleResponse grants it), because deleting a pair
  // mid-stream would pull the conversation out from under the running loop.

  // Original text on the LEFT, new text on the RIGHT, differing lines and
  // words highlighted, with the edited file's path shown above the grid.
  if (hasDiff) {
    const bodyEl = msgDiv.querySelector('.message-body') as HTMLElement | null;
    if (bodyEl) {
      renderDiffInto(
        bodyEl,
        diffOrigin as string,
        diffNew as string,
        typeof diffPath === 'string' ? diffPath : undefined
      );
    }
  }


  // Handle long system messages (broadcast type) truncation.
  if (type === 'broadcast') {
    const body = msgDiv.querySelector('.message-body') as HTMLElement;
    const threshold = log.clientHeight * 0.75; // 3/4 of the chat window height
    // Force layout to get full natural height.
    const fullHeight = body.scrollHeight;
    if (fullHeight > threshold && threshold > 0) {
      // Collapse the body to the threshold.
      body.style.maxHeight = threshold + 'px';
      body.style.overflowY = 'hidden';

      const moreBtn = document.createElement('button');
      moreBtn.className = 'message-more-btn';
      moreBtn.textContent = 'more...';
      moreBtn.style.cssText = 'display:block; float:right; margin-top:4px; cursor:pointer; color:#1a73e8; background:none; border:none; padding:0; font:inherit; text-decoration:underline;';
      msgDiv.appendChild(moreBtn);

      let expanded = false;
      moreBtn.addEventListener('click', () => {
        expanded = !expanded;
        if (expanded) {
          body.style.maxHeight = '';
          body.style.overflowY = '';
          moreBtn.textContent = 'less';
        } else {
          body.style.maxHeight = threshold + 'px';
          body.style.overflowY = 'hidden';
          moreBtn.textContent = 'more';
        }
      });
    }
  }

  // A 'persistable' message offers hover-revealed actions that save its text
  // into the working directory or into the working directory's .axle/skills folder.
  if (signal && signal.toLowerCase() === 'persistable' && text) {
    attachPersistableActions(msgDiv, text, modelName);
  }

  // No scroll here: the bubble may still be waiting for its turn, and
  // revealMessage scrolls the log to the bottom when it actually uncovers it.
}

/**
 * Attach the hover-revealed actions of a 'persistable' message.
 *
 * Two buttons are shown while the pointer is over the message:
 *   - 'Save'           writes the message text into the working directory;
 *   - 'Save as Skill'  writes it into <workingDir>/.axle/skills (created if missing).
 *
 * Both open the SAME inline name editor the chat-log images use (file-name
 * input + confirm check mark + cancel X + error line), so choosing a name
 * behaves identically everywhere. As in the image Save flow, the editor is
 * shown IN PLACE of the buttons: it is inserted at the action bar's position
 * and absolutely positioned in the same top-right corner the 'Save' /
 * 'Save as Skill' buttons occupy (the buttons are hidden while it is open),
 * instead of being appended at the bottom of the message. Once opened it is
 * NOT hover-gated, so it stays visible while the user types. The actual write
 * happens in the MAIN process (axle:savePromptFile) because the renderer is
 * sandboxed; that handler supports BOTH local and remote (ssh://) working
 * directories.
 */
function attachPersistableActions(
  msgDiv: HTMLElement,
  content: string,
  modelName?: string
): void {
  const actions = document.createElement('div');
  actions.className = 'message-actions';

  const pad2 = (n: number): string => String(n).padStart(2, '0');
  const stamp = (d: Date): string =>
    '' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
    '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  const defaultName = (): string => 'prompt-' + stamp(new Date()) + '.md';

  /**
   * Turn whatever the user typed into a plain file name: no directory part,
   * no characters that are illegal on Windows/POSIX, no leading dots, and a
   * '.md' extension when none was given. The main process sanitizes again.
   */
  const normalizeName = (raw: string): string => {
    let name = raw.split(/[\\/]/).pop() || '';
    name = name.replace(/[<>:"/\\|?*]/g, '');
    name = name.replace(/^\.+/, '').trim();
    if (!name) return defaultName();
    if (!/\.[a-zA-Z0-9]+$/.test(name)) name += '.md';
    return name;
  };

  let editor: HTMLElement | null = null;

  const closeEditor = (): void => {
    if (editor) {
      editor.remove();
      editor = null;
    }
    actions.style.display = '';
  };

  /**
   * Open the shared name editor. `asSkill` decides the destination folder:
   * the working directory itself, or its .axle/skills sub-folder.
   */
  const openEditor = (asSkill: boolean): void => {
    if (editor) return;

    // The buttons are REPLACED by the editor while it is open.
    actions.style.display = 'none';

    const panel = document.createElement('div');
    panel.className = 'chat-image-save-editor prompt-save-editor';
    // Clicks inside the editor must not bubble further up.
    panel.addEventListener('click', (e: MouseEvent) => { e.stopPropagation(); });

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'chat-image-save-name';
    nameInput.value = defaultName();
    nameInput.title = asSkill
      ? 'File name (saved into the .axle/skills folder)'
      : 'File name (saved into the working directory)';

    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.className = 'chat-image-save-confirm';
    confirmBtn.textContent = '\u2713';
    confirmBtn.title = 'Confirm the name and save (Enter)';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'chat-image-save-cancel';
    cancelBtn.textContent = '\u2715';
    cancelBtn.title = 'Cancel (Escape)';

    const errorLine = document.createElement('div');
    errorLine.className = 'chat-image-save-error';

    let saving = false;

    const doSave = async (): Promise<void> => {
      if (saving) return;

      const raw = nameInput.value.trim();
      if (!raw) {
        errorLine.textContent = 'Please enter a file name.';
        nameInput.focus();
        return;
      }
      const fileName = normalizeName(raw);

      saving = true;
      confirmBtn.disabled = true;
      errorLine.textContent = '';

      try {
        // A folder highlighted in the Files tab becomes the destination, so a
        // saved prompt (or skill) lands where the user pointed instead of always
        // in the agent's working directory. Both local and ssh:// folders are
        // supported by the handler; no highlight leaves the argument undefined.
        const saveTarget = highlightedSaveTarget();
        const res = await window.axle.savePromptFile(content, modelName, fileName, asSkill, saveTarget);
        if (!res || !res.ok) {
          console.warn('[axle] Save prompt file failed:', res && res.error);
          errorLine.textContent = (res && res.error) || ('Failed to save "' + fileName + '".');
          return;
        }
        console.log('[axle] Prompt file saved:', res.path);
        closeEditor();
        // Reveal and select the saved prompt/skill in the Files tab, exactly
        // like a file created by the file-creator skill or by Paste.
        if (res.path) {
          void highlightFile(res.path);
        }
      } catch (e) {
        console.error('[axle] Save prompt file error:', e);
        errorLine.textContent = 'Failed to save the file.';
      } finally {
        saving = false;
        confirmBtn.disabled = false;
      }
    };

    confirmBtn.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      void doSave();
    });

    cancelBtn.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      closeEditor();
    });

    nameInput.addEventListener('keydown', (e: KeyboardEvent) => {
      e.stopPropagation();
      if (e.key === 'Enter') {
        e.preventDefault();
        void doSave();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeEditor();
      }
    });

    const buttonRow = document.createElement('div');
    buttonRow.className = 'chat-image-save-actions';
    buttonRow.appendChild(confirmBtn);
    buttonRow.appendChild(cancelBtn);

    panel.appendChild(nameInput);
    panel.appendChild(buttonRow);
    panel.appendChild(errorLine);
    // Show the editor IN PLACE of the Save / 'Save as Skill' buttons: it is
    // absolutely positioned in the very top-right corner those buttons occupy
    // (see .chat-image-save-editor.prompt-save-editor in styles.css), exactly
    // like the chat-image editor replaces the image's Save button -- instead of
    // being appended at the bottom of the message. It is NOT hover-gated, so it
    // stays open and visible while the user types even when the pointer leaves
    // the message.
    msgDiv.insertBefore(panel, actions.nextSibling);
    editor = panel;

    nameInput.focus();
    try { nameInput.select(); } catch { /* ignore */ }
  };

  const saveBtn = document.createElement('button');
  saveBtn.type = 'button';
  saveBtn.className = 'message-action-btn';
  saveBtn.textContent = 'Save';
  saveBtn.title = 'Save this message into the working directory';
  saveBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    openEditor(false);
  });

  const skillBtn = document.createElement('button');
  skillBtn.type = 'button';
  skillBtn.className = 'message-action-btn';
  skillBtn.textContent = 'Save as Skill';
  skillBtn.title = 'Save this message into the .axle/skills folder of the working directory';
  skillBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    openEditor(true);
  });

  actions.appendChild(saveBtn);
  actions.appendChild(skillBtn);
  msgDiv.appendChild(actions);
}

/**
 * Put the Send button into its sending or stopping state.
 *
 * MODULE SCOPE on purpose: the state broadcast is handled outside
 * buildWorkspace (one handler serves every panel), so a helper nested in the
 * workspace builder would not be reachable from there. Everything the swap
 * touches lives on the button element itself - icon, `stop-mode` tint and the
 * tooltip/aria label - so no per-panel state is needed and the call is
 * idempotent.
 */
function applySendButtonMode(btn: HTMLButtonElement, running: boolean): void {
  btn.innerHTML = running ? STOP_SVG : SEND_ARROW_SVG;
  btn.classList.toggle('stop-mode', running);
  const label = running ? 'Stop the running task loop' : 'Send the message';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

/**
 * The chat messages written by the user, OLDEST first. User image messages
 * (class 'message user image-message') count as user messages too: they are
 * rendered as the same green bubble the typed messages use.
 */
function userMessagesOf(log: HTMLElement): HTMLElement[] {
  return Array.from(log.querySelectorAll('.message.user')) as HTMLElement[];
}

/**
 * Scroll the chat log so `el` sits at its top edge. The offset is measured from
 * the bounding rects (not offsetTop) so it stays correct no matter what the
 * offsetParent of the message happens to be, and it is clamped to the real
 * scroll range so a short log cannot produce a negative scrollTop.
 */
function scrollLogToElement(log: HTMLElement, el: HTMLElement): void {
  const logRect = log.getBoundingClientRect();
  const elRect = el.getBoundingClientRect();
  const target = log.scrollTop + (elRect.top - logRect.top) - 8;
  const max = Math.max(0, log.scrollHeight - log.clientHeight);
  log.scrollTop = Math.max(0, Math.min(target, max));
}

/**
 * Hide BOTH floating jump buttons and forget how far the user had walked in
 * either direction. The pair behaves as one control: they appear together and
 * disappear together.
 */
function hideScrollToUser(ws: Workspace): void {
  ws.scrollToUserBtn.classList.add('hidden');
  if (ws.scrollToUserDownBtn) ws.scrollToUserDownBtn.classList.add('hidden');
  // The first/last pair belongs to the SAME control: it appears and disappears
  // with the walk arrows, so every path that hides one hides all four.
  if (ws.scrollToFirstMsgBtn) ws.scrollToFirstMsgBtn.classList.add('hidden');
  if (ws.scrollToLastMsgBtn) ws.scrollToLastMsgBtn.classList.add('hidden');
  ws.userJumpIndex = -1;
}

/**
 * Show the floating jump buttons once a task loop has stopped. They are
 * pointless (and stay hidden) while the log holds no user message at all.
 */
function showScrollToUser(ws: Workspace): void {
  if (userMessagesOf(ws.chatLog).length === 0) {
    hideScrollToUser(ws);
    return;
  }
  ws.userJumpIndex = -1;
  ws.scrollToUserBtn.classList.remove('hidden');
  if (ws.scrollToUserDownBtn) ws.scrollToUserDownBtn.classList.remove('hidden');
  // All four are one control: reveal the pair that jumps to an end alongside
  // the pair that walks, never one without the other.
  if (ws.scrollToFirstMsgBtn) ws.scrollToFirstMsgBtn.classList.remove('hidden');
  if (ws.scrollToLastMsgBtn) ws.scrollToLastMsgBtn.classList.remove('hidden');
}

/**
 * Walk UP through the user's messages: the first click lands on the NEWEST user
 * message, the next one on the message before it, and so on. The walk stops at
 * the oldest message (it stays there and the button stays visible); the cursor
 * is only reset when the buttons are hidden again (new send / logout of the
 * state) or when a fresh state arrives.
 *
 * The cursor is SHARED with the down arrow (see jumpToUserMessageDown), so the
 * two buttons walk one single sequence of user messages instead of each keeping
 * its own position.
 */
function jumpToUserMessage(ws: Workspace): void {
  const users = userMessagesOf(ws.chatLog);
  if (users.length === 0) {
    hideScrollToUser(ws);
    return;
  }
  // No message visited yet: start at the newest one. Otherwise step one
  // message further up and stay on the oldest one when the top is reached.
  const next = ws.userJumpIndex < 0 ? users.length - 1 : Math.max(0, ws.userJumpIndex - 1);
  ws.userJumpIndex = next;
  const target = users[next];

  scrollLogToElement(ws.chatLog, target);

  // Flash the message briefly so the jump target is easy to follow.
  target.classList.remove('user-jump-flash');
  void target.offsetWidth; // restart the CSS animation
  target.classList.add('user-jump-flash');
  window.setTimeout(() => target.classList.remove('user-jump-flash'), 1400);
}

/**
 * Walk DOWN through the user's messages -- the exact mirror of
 * jumpToUserMessage: the first click lands on the OLDEST user message, the next
 * one on the message after it, and so on toward the newest. The walk stops at
 * the newest message (it stays there and the button stays visible); the cursor
 * is only reset when the buttons are hidden again or when a fresh state
 * arrives.
 *
 * It moves the SAME cursor as the up arrow, so pressing it after walking up
 * retraces those very messages back toward the newest instead of jumping to the
 * opposite end of the log.
 */
function jumpToUserMessageDown(ws: Workspace): void {
  const users = userMessagesOf(ws.chatLog);
  if (users.length === 0) {
    hideScrollToUser(ws);
    return;
  }
  // No message visited yet: start at the oldest one. Otherwise step one
  // message further down and stay on the newest one when the bottom is reached.
  const next = ws.userJumpIndex < 0 ? 0 : Math.min(users.length - 1, ws.userJumpIndex + 1);
  ws.userJumpIndex = next;
  const target = users[next];

  scrollLogToElement(ws.chatLog, target);

  // Same flash treatment as the up arrow, so both directions feel identical.
  flashJumpTarget(target);
}

/**
 * Flash a jump target so the message that was landed on is easy to follow.
 *
 * Shared by all four jump buttons: the animation is restarted by reading
 * offsetWidth between the class removal and re-addition, which is what makes a
 * second jump to the SAME message flash again instead of doing nothing.
 */
function flashJumpTarget(target: HTMLElement): void {
  target.classList.remove('user-jump-flash');
  void target.offsetWidth; // restart the CSS animation
  target.classList.add('user-jump-flash');
  window.setTimeout(() => target.classList.remove('user-jump-flash'), 1400);
}

/**
 * EVERY message in the log, OLDEST first, whoever wrote it.
 *
 * userMessagesOf() narrows this to the user's own bubbles, which is what the
 * WALK arrows need. The end arrows are different: they move to the beginning or
 * the end of the conversation as it is shown, so they must see assistant
 * replies, tool output and error bubbles too.
 */
function messagesOf(log: HTMLElement): HTMLElement[] {
  return Array.from(log.querySelectorAll('.message')) as HTMLElement[];
}

/**
 * Jump to the FIRST message on screen - the top of the conversation.
 *
 * This is the whole log, not the first USER message: reaching the top of a long
 * conversation should not depend on who happened to speak first. The walk
 * arrows' cursor (userJumpIndex) is deliberately left alone, because it indexes
 * the USER-message array and moving it from here would send those arrows
 * somewhere unrelated.
 */
function jumpToFirstMessage(ws: Workspace): void {
  const messages = messagesOf(ws.chatLog);
  if (messages.length === 0) {
    hideScrollToUser(ws);
    return;
  }
  const target = messages[0];
  scrollLogToElement(ws.chatLog, target);
  flashJumpTarget(target);
}

/**
 * Jump to the LAST message on screen - the bottom of the conversation, whoever
 * wrote it. The mirror of jumpToFirstMessage, and again independent of the walk
 * arrows' user-message cursor.
 */
function jumpToLastMessage(ws: Workspace): void {
  const messages = messagesOf(ws.chatLog);
  if (messages.length === 0) {
    hideScrollToUser(ws);
    return;
  }
  const target = messages[messages.length - 1];
  scrollLogToElement(ws.chatLog, target);
  flashJumpTarget(target);
}

/**
 * Make sure EVERY user message in the log owns a small collapse toggle in its
 * top-right corner.
 *
 * The toggle is a PERMANENT, per-message affordance: an earlier message never
 * loses its button when a new user message arrives, and calling this again is
 * harmless (existing toggles are left exactly as they are).
 */
function attachShrinkButton(log: HTMLElement): void {
  for (const userMsg of userMessagesOf(log)) {
    attachShrinkButtonTo(log, userMsg);
  }
}

/**
 * Give ONE user message its collapse toggle, unless it already has one.
 * Clicking the toggle hides every message between this user message and the
 * NEXT user message (i.e. its whole reply block, or everything after it when
 * it is the newest one) and replaces them with a one-line note; clicking
 * again brings all of those messages back.
 */
/**
 * The shared TOP-RIGHT action row of a message bubble.
 *
 * It hosts the per-message buttons and is created on demand (only for bubbles
 * that actually own one). The row is right-aligned and its children are laid
 * out left to right, which is what puts the DELETE button to the LEFT of the
 * collapse toggle: the delete button is inserted first.
 *
 * Why a row instead of absolutely positioning each button: the number of
 * buttons per bubble varies (delete needs a data-message-id, collapse is only
 * granted to user messages once their turn ends), and a flex row keeps them
 * aligned and non-overlapping without recomputing offsets.
 */
function ensureMessageActions(msgDiv: HTMLElement): HTMLElement {
  let row = msgDiv.querySelector(':scope > .message-top-actions') as HTMLElement | null;
  if (!row) {
    row = document.createElement('div');
    row.className = 'message-top-actions';
    msgDiv.appendChild(row);
  }
  return row;
}

/**
 * Give ONE message bubble its delete button, unless it already has one.
 *
 * Only bubbles that carry a `data-message-id` earn the button: the id is what
 * makes a request/response PAIR addressable, both in the log (every bubble of
 * that turn shares it) and in the agent (local history for the completion API,
 * the stored response on the server for the responses API).
 *
 * Clicking it asks for confirmation, then removes EVERY bubble carrying the
 * same id and tells the agent to drop the pair from the conversation.
 */
function attachDeleteButtonTo(log: HTMLElement, msgDiv: HTMLElement, modelName?: string): void {
  const messageId = msgDiv.dataset.messageId ?? '';
  if (!messageId) return;

  const row = ensureMessageActions(msgDiv);
  // Idempotent: never stack a second delete button on the same bubble.
  if (row.querySelector(':scope > .message-delete-btn')) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'message-delete-btn';
  btn.textContent = '\u00d7'; // multiplication sign: 'delete'
  btn.title = 'Delete this request and its response';
  // FIRST child of the row, so it sits LEFT of the collapse toggle.
  row.insertBefore(btn, row.firstChild);

  btn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    // A delete removes the turn from the CONVERSATION too, so it must be
    // confirmed: unlike collapsing, it cannot be undone by a second click.
    const ok = window.confirm(
      'Delete this request and its response?\n\n' +
        'Every message of this turn is removed from the chat log and from the conversation.'
    );
    if (!ok) return;

    deleteMessagePair(log, messageId, modelName);
  });
}

/**
 * Ensure a bubble owns its delete button when it has a message id. Bubbles
 * without an id (state signals, notes) are left untouched.
 */
function attachDeleteButton(log: HTMLElement, msgDiv: HTMLElement, modelName?: string): void {
  if (!msgDiv.dataset.messageId) return;
  attachDeleteButtonTo(log, msgDiv, modelName);
}

/**
 * Grant the pair delete button to EVERY bubble in the log that carries a
 * message id.
 *
 * Called when a turn finishes (the idle state), never while it streams:
 * a request/response pair is only deletable once the conversation is at rest.
 * Rendered bubbles are never finished before then, so one sweep covers the
 * whole turn - all of its bubbles share the message id, and the button is
 * idempotent per bubble.
 */
function attachDeleteButtons(log: HTMLElement): void {
  for (const msgDiv of Array.from(log.querySelectorAll('.message')) as HTMLElement[]) {
    attachDeleteButton(log, msgDiv);
  }
}

/**
 * Remove EVERY bubble in the log that belongs to `messageId`, then ask the
 * agent to drop the pair from the conversation.
 *
 * Bubbles hidden behind a collapse toggle are expanded first, so the user sees
 * exactly what is going away and no collapsed block is left with a stale
 * 'N messages collapsed' note. The IPC call is fire-and-forget with an error
 * log: the log is already correct from the user's point of view, and a failed
 * server-side delete (e.g. an already-expired response) must not resurrect the
 * bubbles.
 */
function deleteMessagePair(log: HTMLElement, messageId: string, modelName?: string): void {
  // Reveal anything currently collapsed, so the removal is visible and the
  // collapse notes disappear with their blocks.
  for (const el of Array.from(log.querySelectorAll('.msg-collapsed'))) {
    el.classList.remove('msg-collapsed');
  }
  for (const el of Array.from(log.querySelectorAll('.msg-collapsed-note'))) {
    el.remove();
  }
  // A toggle that stayed expanded still holds its state in a closure; the
  // buttons go away with their bubbles below, so no stale handler survives.

  for (const el of Array.from(log.children) as HTMLElement[]) {
    if (el.dataset.messageId === messageId) {
      el.remove();
    }
  }

  void window.axle
    .deleteMessage(messageId, modelName)
    .catch((err: unknown) => console.error('[axle] deleteMessage failed:', err));
}

function attachShrinkButtonTo(log: HTMLElement, userMsg: HTMLElement): void {
  // Idempotent: never stack a second toggle on the same message.
  if (userMsg.querySelector(':scope > .message-top-actions > .message-shrink-btn') ||
      userMsg.querySelector(':scope > .message-shrink-btn')) return;
  // Image bubbles are separate user messages without a reply block.
  if (userMsg.classList.contains('image-message')) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'message-shrink-btn';
  btn.textContent = '\u2212'; // minus sign: 'collapse'
  btn.title = 'Collapse the replies to this message';
  // Appended to the shared top-right row LAST, so it sits RIGHT of the delete
  // button (which is inserted at the front of the same row).
  ensureMessageActions(userMsg).appendChild(btn);

  let collapsedEls: HTMLElement[] = [];
  let note: HTMLElement | null = null;

  const expand = (): void => {
    for (const el of collapsedEls) el.classList.remove('msg-collapsed');
    collapsedEls = [];
    // Sweep the block by POSITION as well. Messages that arrived after the
    // collapse were hidden by foldTailIntoCollapsedBlock, so they never entered
    // collapsedEls; without this second pass they would stay hidden after the
    // note is gone, leaving bubbles the user cannot reach.
    // The sweep starts AT the user message now, because the user message is
    // hidden together with its group: leaving the green bubble on screen while
    // its replies were folded away was exactly the reported bug. Only a
    // user message BEYOND this one ends the sweep.
    const sweep = Array.from(log.children) as HTMLElement[];
    const from = sweep.indexOf(userMsg);
    if (from >= 0) {
      for (let i = from; i < sweep.length; i++) {
        const el = sweep[i];
        if (i > from && el.classList.contains('message') && el.classList.contains('user')) break;
        el.classList.remove('msg-collapsed');
      }
    }
    if (note) {
      note.remove();
      note = null;
    }
    btn.textContent = '\u2212';
    btn.title = 'Collapse the replies to this message';
  };

  const collapse = (): void => {
    const children = Array.from(log.children) as HTMLElement[];
    const start = children.indexOf(userMsg);
    if (start < 0) return;

    // Collect the sibling messages that follow this user message, stopping at
    // the NEXT user message (there is none for the newest one, so in that case
    // everything after it is part of the block).
    // The group that folds is the user message AND its replies: folding only
    // the replies left the green bubble behind, which made the collapsed turn
    // look like the user's own message was the whole conversation.
    const replies: HTMLElement[] = [];
    for (let i = start + 1; i < children.length; i++) {
      const el = children[i];
      if (el.classList.contains('message') && el.classList.contains('user')) break;
      if (el.classList.contains('msg-collapsed-note')) continue;
      if (el.classList.contains('message')) replies.push(el);
    }

    const collected: HTMLElement[] = [userMsg].concat(replies);
    collapsedEls = collected;
    for (const el of collected) el.classList.add('msg-collapsed');

    // The note makes the hidden group discoverable and expands it again on a
    // click, so nothing can be lost behind a collapsed block.
    //
    // It also takes the USER message's place, so it is built the same way: the
    // user's own opening line first (the larger line) and how the turn ENDED
    // underneath it (the smaller one). One glance then answers both 'what did I
    // ask' and 'how did it finish' without expanding anything.
    note = document.createElement('div');
    note.className = 'msg-collapsed-note';

    const head = document.createElement('div');
    head.className = 'msg-collapsed-user';
    head.textContent = firstLineOfMessage(userMsg) || 'Message';
    note.appendChild(head);

    const tailText = replies.length > 0 ? collapsedLabelFor(replies) : '';
    if (tailText) {
      const tail = document.createElement('div');
      tail.className = 'msg-collapsed-last';
      tail.textContent = tailText;
      note.appendChild(tail);
    }

    note.title = 'Click to show the collapsed messages';
    note.addEventListener('click', () => expand());
    // AFTER the user message, which is now hidden: the note inherits the slot
    // the green bubble used to occupy instead of opening a new one below it.
    userMsg.insertAdjacentElement('afterend', note);

    btn.textContent = '+';
    btn.title = 'Show the collapsed messages';
  };

  btn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    if (collapsedEls.length > 0) expand();
    else collapse();
  });
}

/**
 * One-line, length-clipped summary of a message bubble's text.
 *
 * The collapse note is a single-line affordance, so any multi-paragraph body
 * (markdown, tool output, JSON) is flattened to one line and clipped. Clipping
 * rather than wrapping is deliberate: the note must not grow with the message
 * it stands for, otherwise collapsing a long turn saves nothing.
 */
function summarizeMessageText(msgDiv: HTMLElement, maxLen = 160): string {
  const body = msgDiv.querySelector(':scope > .message-body') as HTMLElement | null;
  const raw = (body ? body.textContent : msgDiv.textContent) ?? '';
  const oneLine = raw.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) {
    return oneLine;
  }
  return oneLine.slice(0, maxLen - 1).trimEnd() + '\u2026';
}

/**
 * FIRST LINE of a message bubble's text, length-clipped.
 *
 * The collapse note stands in for the whole turn, and the user's own words are
 * what identifies it - but only their opening line. A pasted stack trace or a
 * multi-paragraph request would otherwise push the closing message off the
 * note, so everything from the first line break on is dropped. Real line breaks
 * are what split here, not the visual wrapping, so a soft-wrapped paragraph
 * keeps its whole text and only a genuinely multi-line message is truncated.
 */
function firstLineOfMessage(msgDiv: HTMLElement, maxLen = 160): string {
  const body = msgDiv.querySelector(':scope > .message-body') as HTMLElement | null;
  const raw = (body ? body.textContent : msgDiv.textContent) ?? '';
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
  const oneLine = firstLine.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxLen) {
    return oneLine;
  }
  return oneLine.slice(0, maxLen - 1).trimEnd() + '\u2026';
}

/**
 * Label for a collapsed block: the LAST message that carries text.
 *
 * Walking backwards means the note always names how the turn ENDED (e.g.
 * 'Conversation is completed in 3 turns.') rather than how it started. Bubbles
 * without text - an image bubble, an empty state bubble - are skipped so they
 * cannot blank the label; when nothing in the block has text at all, the old
 * count wording is kept as the fallback.
 */
function collapsedLabelFor(els: HTMLElement[]): string {
  for (let i = els.length - 1; i >= 0; i--) {
    const text = summarizeMessageText(els[i]);
    if (text) {
      return text;
    }
  }
  return els.length === 1 ? '1 message collapsed' : els.length + ' messages collapsed';
}

/**
 * Fold away the reply block of EVERY user message that still has one open,
 * exactly as a click on that message's own collapse toggle would.
 *
 * Called when a NEW turn starts streaming. Folding the accumulated history at
 * that moment keeps the log readable as turns pile up, while the turn that just
 * FINISHED stays expanded until the next turn supersedes it - collapsing on
 * completion would hide the very answer the user is waiting for.
 *
 * Why this CLICKS the button instead of repeating the DOM walk: the collapse
 * logic and its state (collapsedEls, note) live in the closure created by
 * attachShrinkButtonTo. Clicking the button is the only way to drive that one
 * implementation, so there is a single source of truth and no chance of the
 * closure's state drifting away from the classes on screen.
 *
 * The state guard is REQUIRED, not defensive noise:
 *   - the click handler TOGGLES, so clicking an already-collapsed block would
 *     EXPAND it (the opposite of what the caller wants);
 *   - calling collapse() a second time would collect the same bubbles again
 *     and insert a SECOND 'N messages collapsed' note.
 * Only an expanded block ('\u2212') is therefore clicked. A block the user has
 * manually collapsed is left alone, and because the idle signal fires once per
 * turn, a block the user re-expands afterwards is never re-collapsed by a later
 * turn - by then the NEWEST user message is a different bubble.
 */
function collapseAllReplies(log: HTMLElement): void {
  for (const userMsg of userMessagesOf(log) as HTMLElement[]) {
    const btn = (
      userMsg.querySelector(':scope > .message-top-actions > .message-shrink-btn') ||
      userMsg.querySelector(':scope > .message-shrink-btn')
    ) as HTMLButtonElement | null;
    // No toggle means nothing to fold. The NEWEST user message only earns its
    // toggle once its own turn finishes, which is what keeps the turn that just
    // completed expanded while it streams no longer, and an image-only user
    // message never gets a toggle at all.
    if (!btn) continue;
    // Already folded: the handler toggles, so a blind click would EXPAND it.
    // Skipping keeps this idempotent and leaves a hand-collapsed block alone.
    if (btn.textContent !== '\u2212') continue;
    btn.click();
  }
}

/**
 * Build an isolated workspace panel for a single model and wire up all of its
 * per-tab event handlers (bound to this model's name). Returns the Workspace.
 */
function buildWorkspace(model: ModelConfig): Workspace {
  const modelName = model.name;

  const panel = document.createElement('div');
  panel.className = 'chat-area workspace hidden';
  panel.dataset.model = modelName;

  // Chat-input tool buttons. They used to be text buttons on a separate
  // 'controls' bar above the chat box; they are now ICON buttons that sit on
  // the top-left of the chat input box itself, so the input keeps a single
  // compact row of tools. The visible labels moved into the tooltips.
  const btnSkills = document.createElement('button');
  btnSkills.type = 'button';
  btnSkills.className = 'tool-btn';
  btnSkills.innerHTML = ICON_SKILLS;
  btnSkills.title = 'Get Skills';

  const btnReload = document.createElement('button');
  btnReload.type = 'button';
  btnReload.className = 'tool-btn';
  btnReload.innerHTML = ICON_RELOAD;
  btnReload.title = 'Reload skills (re-read the skills folder)';

  const btnClear = document.createElement('button');
  btnClear.type = 'button';
  btnClear.className = 'tool-btn tool-btn-danger';
  btnClear.innerHTML = ICON_CLEAR;
  btnClear.title = 'Clear the chat log';

  // 'Collapse all' button: folds every finished turn in the chat log into a
  // one-line summary. It sits immediately LEFT of the destructive Clear button,
  // because both act on the whole log while clear is the one that destroys it.
  // The button reuses the per-message collapse toggles instead of touching the
  // DOM itself, so there is a single implementation of the folding logic (see
  // the handler below). It is collapse-only: already-folded turns are left
  // untouched, and there is no expand-all counterpart.
  const btnCollapseAll = document.createElement('button');
  btnCollapseAll.type = 'button';
  btnCollapseAll.className = 'tool-btn';
  btnCollapseAll.innerHTML = ICON_COLLAPSE_ALL;
  btnCollapseAll.title = 'Collapse all conversations';

  // The current-directory label is no longer displayed (the working directory
  // is shown in the right-dock Files tab), but the element is kept so
  // ws.dirLabel.textContent assignments elsewhere still work.
  const dirLabel = document.createElement('span');
  dirLabel.className = 'current-dir hidden';
  dirLabel.textContent = 'Loading...';

  // NOTE: the 'Change Dir' control now lives in the right-dock 'Files' tab
  // (its '...' button). It was removed from the workspace controls; the
  // dock tab invokes the handler registered via setFilesChangeDirHandler().
  // The current-directory display was removed from the controls bar. The
  // dirLabel element and the Workspace.dirLabel field are kept intact so other
  // references (ws.dirLabel.textContent = ...) still compile, but the label is
  // no longer appended/shown here.
  //
  // The standalone 'Stop' button was REMOVED from the controls bar. Stopping

  // the running task loop is now handled by the Send button, which turns into
  // 'Stop' (light orange) for the duration of the loop (see handleResponse).

  // NOTE: the 'Logs' button was removed from the controls bar. The Logs dock
  // tab can still be opened programmatically (openRightTab(LOGS_TAB_ID)), but
  // there is no longer a button for it on this bar.

  // NOTE: the 'Files' button was removed from the controls bar. The Files dock
  // tab can still be opened programmatically (openRightTab(FILES_TAB_ID)).


  // Chat log. The log itself stays the scroll container; it is placed inside
  // a positioned wrapper so the floating 'jump to an earlier user message'
  // button can be pinned to the bottom-right corner of the chat window
  // WITHOUT taking part in the layout (and without ever scrolling away with
  // the messages).
  const chatLogWrap = document.createElement('div');
  chatLogWrap.className = 'chat-log-wrap';

  const chatLog = document.createElement('div');
  chatLog.className = 'chat-log';
  chatLogWrap.appendChild(chatLog);

  // Links inside chat messages open in the system default browser instead of
  // navigating the app window.
  //
  // ONE delegated listener on the log covers every bubble, including the ones
  // rendered later from a broadcast, and every link markdown-it emits: a
  // markdown link, a linkified bare URL, or a `target="_blank"` anchor. The
  // click is always cancelled locally (the anchor must never start a
  // navigation in this window) and the URL is handed to the MAIN process,
  // which validates it again and passes it to shell.openExternal. Only
  // http/https is forwarded; other schemes (file:, javascript:, custom
  // handlers) are dropped so a message can never launch an arbitrary handler.
  chatLog.addEventListener('click', (e: MouseEvent) => {
    const target = e.target as Element | null;
    if (!target || typeof target.closest !== 'function') {
      return;
    }
    const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
    if (!anchor) {
      return;
    }
    let url: URL;
    try {
      url = new URL(anchor.getAttribute('href') || '', document.baseURI);
    } catch {
      // A relative or malformed href is not something the OS can open.
      e.preventDefault();
      return;
    }
    e.preventDefault();
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return;
    }
    void window.axle.openExternal(url.toString());
  });

  // Floating up-arrow button (hidden until a state broadcast arrives).
  const scrollToUserBtn = document.createElement('button');
  scrollToUserBtn.type = 'button';
  scrollToUserBtn.className = 'chat-log-scroll-btn hidden';
  scrollToUserBtn.title = 'Jump to the latest user message';
  scrollToUserBtn.innerHTML = UP_ARROW_SVG;
  chatLogWrap.appendChild(scrollToUserBtn);

  // Second floating button: the down arrow. It mirrors the up arrow (same
  // size/shape) and walks the user's messages in the OPPOSITE direction --
  // oldest first, then forward toward the newest. The `-down` class only
  // changes where it sits (see styles.css) so the two never overlap.
  const scrollToUserDownBtn = document.createElement('button');
  scrollToUserDownBtn.type = 'button';
  scrollToUserDownBtn.className = 'chat-log-scroll-btn chat-log-scroll-btn-down hidden';
  scrollToUserDownBtn.title = 'Jump to the earliest user message';
  scrollToUserDownBtn.innerHTML = DOWN_ARROW_SVG;
  chatLogWrap.appendChild(scrollToUserDownBtn);

  // Second row of the same control: jump STRAIGHT to an end of the log.
  //
  // The pair above WALKS the user's messages one at a time, which is right for
  // reading a conversation in order but slow for a long one. These two move to
  // the first or last user message in a single click. Double-chevron glyphs
  // distinguish 'go to the end' from 'take one step'.
  const scrollToFirstMsgBtn = document.createElement('button');
  scrollToFirstMsgBtn.type = 'button';
  scrollToFirstMsgBtn.className = 'chat-log-scroll-btn chat-log-scroll-btn-first hidden';
  scrollToFirstMsgBtn.title = 'Jump to the first message';
  scrollToFirstMsgBtn.innerHTML = SCROLL_FIRST_ARROW_SVG;
  chatLogWrap.appendChild(scrollToFirstMsgBtn);

  const scrollToLastMsgBtn = document.createElement('button');
  scrollToLastMsgBtn.type = 'button';
  scrollToLastMsgBtn.className = 'chat-log-scroll-btn chat-log-scroll-btn-last hidden';
  scrollToLastMsgBtn.title = 'Jump to the last message';
  scrollToLastMsgBtn.innerHTML = SCROLL_LAST_ARROW_SVG;
  chatLogWrap.appendChild(scrollToLastMsgBtn);

  panel.appendChild(chatLogWrap);

  // Input area (chat box). It is a vertical stack: a compact row of ICON
  // TOOL buttons aligned to the top-RIGHT, then the text box with the Send
  // button (and, trailing it, the tools toggle). The old 'controls' bar was
  // removed entirely.
  const inputArea = document.createElement('div');
  inputArea.className = 'input-area';

  // Pasted-image attachments: createAttachmentState() (src/attachment.ts) builds
  // the attachment icon button. While nothing is pending it stays grayed out;
  // as soon as at least one image is attached it takes the Send button's accent
  // color and shows a count badge. Clicking it toggles the popover that lists
  // every pending image (thumbnail + name + size + '×' remove), with a
  // 'Clear all' action in its footer.
  const attachment = createAttachmentState();
  // Token-usage odometer: an icon button sitting right AFTER the attachment
  // button. Hovering it opens a popup with three tabs (last turn / last
  // conversation / session total) plus the model's running total; the figures
  // are fetched from the main process each time the popup opens.
  const tokenUsage = createTokenUsageControl(modelName);
  // 'Previous response id' control: a second icon button in the same tool row.
  // It opens a one-field popover; the value is read at send time and cleared
  // right after the message is handed to the agent.
  // The id field is only editable for models that actually talk to the
  // Responses API; otherwise the icon still opens the popover but the input
  // is disabled (with a hint explaining why).
  const prevResp = createPrevRespIdState({ enabled: Boolean(model.responses) });

  // Top-left tool row: attachments, skills, reload, clear.
  const inputTools = document.createElement('div');
  inputTools.className = 'input-tools collapsed';
  inputTools.appendChild(attachment.button);
  inputTools.appendChild(tokenUsage.button);
  inputTools.appendChild(prevResp.button);
  inputTools.appendChild(btnSkills);
  inputTools.appendChild(btnReload);
  inputTools.appendChild(btnCollapseAll);
  inputTools.appendChild(btnClear);
  inputTools.appendChild(dirLabel); // kept in the DOM, hidden by CSS

  // Second row: the text box and the Send button.
  const inputRow = document.createElement('div');
  inputRow.className = 'input-row';

  // Tools toggle: a double-up-arrow sitting to the RIGHT of the Send button.
  // The icon tool row above starts COLLAPSED, so this button is the only way to
  // reveal it; clicking it again hides the row and leaves just the arrow (and
  // the text box) behind. aria-expanded + the title keep the state announced.
  const btnToggleTools = document.createElement('button');
  btnToggleTools.type = 'button';
  btnToggleTools.className = 'tools-toggle';
  btnToggleTools.title = 'Show tools';
  btnToggleTools.setAttribute('aria-expanded', 'false');
  btnToggleTools.innerHTML = DOUBLE_UP_ARROW_SVG;
  btnToggleTools.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    const nowCollapsed = inputTools.classList.toggle('collapsed');
    btnToggleTools.classList.toggle('expanded', !nowCollapsed);
    btnToggleTools.setAttribute('aria-expanded', String(!nowCollapsed));
    btnToggleTools.title = nowCollapsed ? 'Show tools' : 'Hide tools';
  });

  /**
   * Open the tool row if it is currently collapsed, keeping the toggle button's
   * class / aria-expanded / title in sync. Idempotent: it is a no-op when the
   * row is already open, so callers may invoke it unconditionally.
   *
   * Used to surface the row automatically when something in it becomes
   * relevant -- in particular when an image is pasted or dropped, because the
   * attachment button (and its count badge) lives in there.
   */
  const expandTools = (): void => {
    if (!inputTools.classList.contains('collapsed')) return;
    inputTools.classList.remove('collapsed');
    btnToggleTools.classList.add('expanded');
    btnToggleTools.setAttribute('aria-expanded', 'true');
    btnToggleTools.title = 'Hide tools';
  };

  /**
   * Close the tool row, keeping the toggle button's class / aria-expanded /
   * title in sync. Mirror image of expandTools(); also idempotent, so callers
   * may invoke it unconditionally.
   */
  const collapseTools = (): void => {
    if (inputTools.classList.contains('collapsed')) return;
    inputTools.classList.add('collapsed');
    btnToggleTools.classList.remove('expanded');
    btnToggleTools.setAttribute('aria-expanded', 'false');
    btnToggleTools.title = 'Show tools';
  };

  // How long the tool row stays open after one of its buttons is clicked
  // before it folds itself away again (milliseconds).
  const TOOLS_AUTO_COLLAPSE_DELAY = 5000;

  // Pending auto-collapse timer id, or null when no countdown is running.
  let toolsAutoCollapseTimer: number | null = null;

  /** Drop any pending auto-collapse so the row stays open. */
  const cancelToolsAutoCollapse = (): void => {
    if (toolsAutoCollapseTimer !== null) {
      window.clearTimeout(toolsAutoCollapseTimer);
      toolsAutoCollapseTimer = null;
    }
  };

  /**
   * (Re)start the auto-collapse countdown. Called on every tool-button click, so
   * repeated clicks PUSH the deadline out instead of stacking timers. The
   * callback clears its own id and bails out when the panel is no longer in the
   * document (the workspace may have been removed while it was pending), which
   * keeps a torn-down tab from keeping a stale timer alive.
   */
  const scheduleToolsAutoCollapse = (): void => {
    cancelToolsAutoCollapse();
    toolsAutoCollapseTimer = window.setTimeout(() => {
      toolsAutoCollapseTimer = null;
      if (!inputTools.isConnected) return;
      collapseTools();
    }, TOOLS_AUTO_COLLAPSE_DELAY);
  };

  // Auto-collapse trigger: clicking ANY tool button in the row except the
  // attachment button. The attachment button owns a popover -- folding the row
  // away underneath it would yank that popover out of sight -- so it is
  // explicitly excluded (by identity AND by its .attachment-btn class, since it
  // does not carry .tool-btn anyway). Delegation is used so that buttons added
  // to the row later are covered without extra wiring.
  inputTools.addEventListener('click', (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const toolBtn = target ? target.closest('.tool-btn') : null;
    if (!toolBtn) return;
    if (toolBtn === attachment.button || toolBtn.classList.contains('attachment-btn')) return;
    expandTools();
    scheduleToolsAutoCollapse();
  });

  // A manual hide via the toggle button also cancels the countdown: the row is
  // already gone, so the pending timer has nothing left to do.
  btnToggleTools.addEventListener('click', () => {
    cancelToolsAutoCollapse();
  });

  const messageInput = document.createElement('textarea');
  // The placeholder names the new-line key because Enter SENDS (see the
  // keydown handler below) and a box that starts at one line gives no other
  // hint that a multi-line draft is possible. SHIFT+Enter is what the handler
  // leaves to the browser: it is the only combination that inserts a newline,
  // which is why it is the one advertised - Ctrl+Enter is not bound at all.
  messageInput.placeholder = 'Type a message... (Shift+Enter for a new line)';
  // ONE row, so an empty box is exactly one line tall. autoGrowInput() below
  // raises it as the text wraps; nothing needs the old three-line default.
  messageInput.rows = 1;

  /**
   * Resize the text box to fit its content, from one line up to a ceiling.
   *
   * The box grows BOTTOM-TO-TOP in practice because .input-area is the last
   * child of the panel: the chat log above it is the flexible one, so an extra
   * row of input takes its height from the log rather than pushing the input
   * down. Nothing here has to scroll the viewport - the layout does it.
   *
   * The CEILING is a fraction of the WINDOW, not a hard-coded pixel count, so
   * the compose box scales with the app rather than with this pane: it stops at
   * 65% of the window height (and never below one line, so a tiny window still
   * shows a usable box). Past that point the box stops growing and scrolls
   * internally.
   */
  const autoGrowInput = (): void => {
    // Reset first: scrollHeight is the CONTENT height, but measuring it while
    // an old explicit height is still applied never lets the box SHRINK.
    messageInput.style.height = 'auto';
    // scrollHeight excludes the borders while `style.height` (border-box, see
    // .input-row textarea in styles.css) includes them, so the borders are
    // added explicitly. Without this the box is always 2px shorter than its
    // own content and keeps a scrollbar visible even on a single line.
    const styles = window.getComputedStyle(messageInput);
    const borderY =
      (parseFloat(styles.borderTopWidth) || 0) + (parseFloat(styles.borderBottomWidth) || 0);
    const content = messageInput.scrollHeight + borderY;
    const oneLine = messageInput.offsetHeight;
    // The ceiling: 65% of the WINDOW, so the composer still leaves the
    // conversation visible above it while a long draft gets real room. Floored
    // at one line so a very short window still shows a usable box instead of a
    // sliver.
    const maxHeight = Math.max(oneLine, Math.round(window.innerHeight * 0.65));
    const next = Math.min(content, maxHeight);
    messageInput.style.height = next + 'px';
    // Only once it has hit the ceiling does the box scroll inside itself;
    // otherwise every keystroke would flash a scrollbar while it grows.
    messageInput.style.overflowY = content > maxHeight ? 'auto' : 'hidden';
  };

  messageInput.addEventListener('input', autoGrowInput);
  // A window resize changes the ceiling, so the box is re-measured (and
  // re-capped) when the window changes size.
  window.addEventListener('resize', autoGrowInput);

  // Remember where the caret sits, so a path copied in from the Files tab lands
  // AT that spot (see the setFilesInsertToChatHandler registration). This has to
  // be tracked here: clicking a Files-tab row blurs the text box, and a blurred
  // textarea reports 0/0 - useless for deciding where to insert. Every event
  // that can move the caret records it, so the last real position is known even
  // while the box is not focused.
  for (const evt of ['keyup', 'click', 'input', 'mouseup', 'select', 'blur'] as const) {
    messageInput.addEventListener(evt, () => {
      rememberChatCaret(messageInput);
    });
  }

  const btnSend = document.createElement('button');
  // Tag the Send button with a dedicated class. Its disabled appearance is
  // defined by the `.send-btn:disabled` rule in styles.css; because setting
  // the button's `disabled` property reflects to the `disabled` attribute,
  // that rule takes effect automatically whenever the button is toggled
  // (see handleResponse, which disables the button while the agent runs).
  btnSend.className = 'send-btn';
  // An ICON rather than the words 'Send' / 'Stop': the button has to stay one
  // line tall beside a box that grows, and a word would either wrap or stretch
  // it. The same helper flips it to the stop glyph while the loop runs.
  applySendButtonMode(btnSend, false);
  inputRow.appendChild(messageInput);
  inputRow.appendChild(btnSend);
  // The toggle TRAILS the Send button: both controls flank the text box, and
  // the row reads left-to-right as 'type, send, options'.
  inputRow.appendChild(btnToggleTools);

  inputArea.appendChild(inputTools);
  inputArea.appendChild(inputRow);
  // The popover is absolutely positioned against .input-area, so it floats
  // above the chat box without consuming layout space.
  inputArea.appendChild(attachment.popup);
  inputArea.appendChild(tokenUsage.popup);
  inputArea.appendChild(prevResp.popup);
  panel.appendChild(inputArea);

  // Pending images for this chat box (used by the paste handler below).
  const attachments = attachment.state;

  /**
   * Lock or unlock every control of the input-tools row at once.
   *
   * The row is locked while this model's task loop is RUNNING: each of these
   * controls acts on the conversation the agent is currently mutating (read the
   * skills, wipe the log, fold the turns, chain the next response), so they are
   * unreachable until the agent reports 'idle' again. Everything is restored on
   * unlock.
   *
   * The paperclip is NOT simply forced to `disabled`: renderAttachments owns a
   * rule of its own (it is greyed out while no image is pasted), so its normal
   * state is recomputed first and the running lock is ORed on top. Unlocking
   * therefore restores 'disabled while empty' instead of enabling a button that
   * has nothing to show.
   */
  const setToolsDisabled = (disabled: boolean): void => {
    renderAttachments(attachments);
    attachment.button.disabled = attachment.button.disabled || disabled;
    // The previous-response-id button is never disabled by its own control
    // (only its INPUT is, for models that do not use the Responses API), so a
    // plain assignment is enough and cannot clobber a permanent rule.
    prevResp.state.btn.disabled = disabled;
    tokenUsage.button.disabled = disabled;
    btnSkills.disabled = disabled;
    btnReload.disabled = disabled;
    btnCollapseAll.disabled = disabled;
    btnClear.disabled = disabled;

    if (disabled) {
      // A popover left open would be severed from its now-dead button while its
      // fields stayed editable, so every one of them is dismissed.
      attachment.state.popup.classList.add('hidden');
      tokenUsage.popup.classList.add('hidden');
      prevResp.state.popup.classList.add('hidden');
      hidePrevRespMenu();
    }
  };

  const ws: Workspace = {
    panel,
    chatLog,
    messageInput,
    dirLabel,
    isRunning: false,
    btnSend,
    attachments,
    setToolsDisabled,
    scrollToUserBtn,
    userJumpIndex: -1,
    scrollToUserDownBtn,
    scrollToFirstMsgBtn,
    scrollToLastMsgBtn,
  };

  // Track this panel's pending pasted images so getPastedImages() /
  // window.pastedImages can resolve them for the model in focus.
  registerAttachment(modelName, attachments);
  registerPrevRespId(modelName, prevResp.state);

  // Floating up-arrow button: each click walks one user message further up
  // (newest first) and flashes the message it landed on.
  scrollToUserBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    jumpToUserMessage(ws);
  });

  // Down arrow: walk the user's messages in the opposite direction.
  scrollToUserDownBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    jumpToUserMessageDown(ws);
  });

  // The pair below them jumps straight to an end of the log instead of walking.
  scrollToFirstMsgBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    jumpToFirstMessage(ws);
  });

  scrollToLastMsgBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    jumpToLastMessage(ws);
  });

  // ---- Per-tab event handlers (bound to THIS model name) ----
  const doSend = (): void => {
    const text = messageInput.value.trim();
    // Pending pasted images for this chat box. The wire format is a list of
    // { format, content(base64) } objects; only the first 5 are sent (the
    // agent enforces the same hard limit).
    const pending = attachments.items.slice(0, 5);
    const attachmentList = pending.map((img) => ({
      format: (img.mimeType.split('/')[1] || 'png'),
      content: img.base64,
    }));
    const attachmentsToSend = attachmentList.length > 0 ? attachmentList : undefined;

    // Allow sending when there is text OR at least one attached image.
    if (!text && !attachmentsToSend) return;

    // A new turn begins: the floating 'jump to an earlier user message'
    // button goes away (it belongs to the turn that just ended).
    hideScrollToUser(ws);
    // Blocks the user collapsed STAY collapsed. Sending a message starts a new
    // turn; it must not reopen history the user deliberately hid. The toggles
    // are permanent per-message affordances and attaching one is idempotent,
    // so every earlier block keeps its hidden replies and its 'N messages
    // collapsed' note, while this turn's replies append below and stay visible.

    // ONE user bubble carries EVERYTHING this send contributed: its attached
    // images (inline thumbnails, click to enlarge) followed by the typed text.
    // Keeping them together is what makes the per-message collapse toggle
    // work: two consecutive 'user' bubbles would look like two separate turns,
    // and the earlier one's toggle would stop immediately at the next user
    // message with nothing to collapse. The dataUrl stays valid after the
    // pending list is cleared (clearPastedImages only revokes the optional
    // object URLs, not the data: URLs).
    const imagesToShow = pending.map((img) => ({ dataUrl: img.dataUrl, name: img.name }));

    // The id of this turn. The UI GENERATES it before sending, so the user
    // bubble drawn just below and every message the agent emits for this turn
    // share one id (each bubble exposes it as data-message-id). It is sent
    // along with the message so the agent loop can echo it back.
    const messageId = generateMessageId();

    if (imagesToShow.length > 0 || text) {
      // The shared bubble builder supplies the header / divider / time and the
      // (markdown-formatted) text body; the images are added into that very
      // same body below so one bubble holds both.
      renderMessageInto(chatLog, 'user', text, '', '', modelName, undefined, messageId);

      if (imagesToShow.length > 0) {
        const lastMsg = chatLog.lastElementChild as HTMLElement | null;
        const bodyEl = lastMsg
          ? (lastMsg.querySelector('.message-body') as HTMLElement | null)
          : null;
        if (bodyEl) {
          // APPENDED BELOW the text, walking FORWARDS so the images keep the
          // order they were attached in. Appending (rather than inserting at
          // the front) is what puts the typed text on top; it also handles any
          // number of images, each on its own row.
          for (const img of imagesToShow) {
            const bigImg = document.createElement('img');
            bigImg.className = 'chat-image';
            bigImg.src = img.dataUrl;
            bigImg.alt = img.name || 'attachment';
            bigImg.title = img.name || 'Click to enlarge';
            bigImg.style.cursor = 'pointer';
            // display: block makes every image its own row, so several images
            // stack vertically instead of flowing inline next to each other.
            bigImg.style.display = 'block';
            // Separates the image block from the text above it.
            bigImg.style.marginTop = '6px';
            // Original size unless it exceeds the chat window: cap the width to
            // the message width and the height to the visible chat-log height.
            // Both are MAX constraints, so the browser scales the image down
            // preserving its aspect ratio; a smaller image keeps its natural
            // size untouched. Clicking it enlarges to the TRUE original size in
            // the full-screen overlay.
            bigImg.style.maxWidth = '100%';
            bigImg.style.height = 'auto';
            bigImg.style.maxHeight = Math.max(0, chatLog.clientHeight) + 'px';
            bigImg.addEventListener('click', () => showImageOverlay(img.dataUrl, img.name || ''));
            bodyEl.appendChild(bigImg);
          }
        }
      }
    }

    // NOTE: the collapse toggle is NOT attached here. A user message only
    // earns a toggle once its turn reaches a state (see the idle branch
    // of the state handler), so a bubble that is still being answered
    // never shows one. Once granted, the toggle is permanent.
    messageInput.value = '';
    // The message now lives in the log, so the box goes back to ONE line.
    // Clearing `value` alone is not enough: autoGrowInput() sets an explicit
    // pixel height, and that height would survive the clear, leaving an empty
    // box still several rows tall. Re-measuring resets it to 'auto' first, so
    // it can shrink as well as grow.
    autoGrowInput();
    // Pin to the newest message AFTER the collapse, not before: shrinking the
    // composer hands those rows back to the log, and scrolling first would
    // leave the view a few lines short of the message that was just sent.
    chatLog.scrollTop = chatLog.scrollHeight;
    // A previous response id, when present, chains this turn to that earlier
    // Responses API response. It is read once here and CLEARED immediately
    // after the send so the next message starts fresh unless the user sets
    // another id.
    const prevRespId = prevResp.state.input.value.trim();
    window.axle.talk(text, modelName, attachmentsToSend, prevRespId || undefined, messageId);
    if (prevRespId) {
      clearPrevRespId(prevResp.state);
    }

    // Clear this model's pending images now that they have been sent (this
    // also refreshes the 'Attachments' button/popover via renderAttachments).
    if (attachmentsToSend) {
      clearPastedImages(modelName);
    }

    // The turn has been handed to the agent, so this is the safest place to arm
    // the tool-row auto-collapse: it runs LAST, after every other effect of the
    // send, and it also covers sending with the Enter key (which never fires a
    // click on the Send button). An already-collapsed row is left alone.
    if (!inputTools.classList.contains('collapsed')) scheduleToolsAutoCollapse();
  };

  // Send button. While this model's task loop is running the button doubles
  // as the Stop button (its text is 'Stop', see handleResponse) and a click
  // requests a stop; otherwise it sends the message. The Enter key below is
  // intentionally ignored while running: stopping is MOUSE-ONLY.
  btnSend.addEventListener('click', () => {
    if (ws.isRunning) {
      window.axle.stop(modelName);
      return;
    }
    doSend();
  });

  // Sending also re-arms the auto-collapse countdown: an open tool row stays
  // visible for about five seconds (so the click feels acknowledged) and then
  // folds itself away, exactly as a tool-button click would. A collapsed row is
  // left alone, so nothing is scheduled when the tools are already tucked away.
  // Kept as a SEPARATE listener so the send/stop handler above is untouched.
  btnSend.addEventListener('click', () => {
    if (!inputTools.classList.contains('collapsed')) scheduleToolsAutoCollapse();
  });

  messageInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      // While a task loop is running, Enter does NOTHING: stopping is
      // mouse-only (via the Send/Stop button). This prevents accidentally
      // sending/stopping mid-task from the keyboard.
      if (ws.isRunning) return;
      doSend();
    }
  });

  // Capture images pasted into this chat box. Text paste is deliberately
  // left untouched: handleImagePaste only preventDefaults when the clipboard
  // actually holds at least one image.
  messageInput.addEventListener('paste', (e: ClipboardEvent) => {
    // Reveal the tool row once the images are actually attached, so the
    // paperclip's count badge (and the popover that can remove them) is
    // visible instead of hidden behind the collapsed row.
    void (async () => {
      await handleImagePaste(e, attachments);
      if (attachments.items.length > 0) expandTools();
      // Attaching re-renders the paperclip, which recomputes its own disabled
      // state from the pending count; while the loop is running the row has to
      // stay locked, so the running lock is applied again on top.
      if (ws.isRunning) ws.setToolsDisabled(true);
    })();
  });

  // Capture images DRAGGED into the chat-box area. TWO kinds of drag end up in
  // the same attachment list (same pipeline as paste):
  //   - a picture dragged in from the OS file manager, which carries real File
  //     objects (handleImageDrop), and
  //   - an IMAGE ROW dragged out of the Files tab, which carries only a PATH
  //     (handleImagePathDrop reads its bytes through axle.readImageFile).
  // Only image drags are intercepted; text/other drags keep their default
  // behavior, and the OS path is left entirely untouched when the drag is ours.
  const dragHasImage = (e: DragEvent): boolean => {
    if (isFilesImageDrag(e)) return true;
    const dt = e.dataTransfer;
    if (!dt) return false;
    for (const item of Array.from(dt.items ?? [])) {
      if (item.kind === 'file' && item.type.startsWith('image/')) return true;
    }
    for (const file of Array.from(dt.files ?? [])) {
      if (file.type.startsWith('image/')) return true;
    }
    return false;
  };

  // Paint the chat box as a drop target while an image hovers it, so the
  // gesture is visibly accepted. The class is removed on dragleave and again
  // when the drag ends anywhere (see the document listeners below), which keeps
  // a cancelled drag from leaving the highlight behind.
  const clearDropHover = (): void => inputArea.classList.remove('drop-hover');
  inputArea.addEventListener('dragover', (e: DragEvent) => {
    if (!dragHasImage(e)) return; // Let non-image drags behave normally.
    e.preventDefault();
    if (e.dataTransfer) {
      // A Files-tab image may ALSO be dropped on a folder to move it, so the
      // gesture is a COPY here: the file itself is never relocated.
      e.dataTransfer.dropEffect = 'copy';
    }
    inputArea.classList.add('drop-hover');
  });
  inputArea.addEventListener('dragleave', (e: DragEvent) => {
    // Moving onto a CHILD fires dragleave on the container as well; ignoring
    // those keeps the highlight from flickering while the pointer crosses the
    // text box or the buttons inside the chat box.
    const to = e.relatedTarget as Node | null;
    if (to && inputArea.contains(to)) return;
    clearDropHover();
  });
  inputArea.addEventListener('drop', (e: DragEvent) => {
    clearDropHover();
    // Same as paste: once images are attached, surface the tool row so the
    // paperclip badge and its popover are reachable.
    void (async () => {
      // A Files-tab drag is handled FIRST and consumes the gesture: its payload
      // is a path, not a File, so the OS handler would find nothing to read.
      const handled = await handleImagePathDrop(e, attachments, modelName);
      if (!handled) {
        await handleImageDrop(e, attachments);
      }
      if (attachments.items.length > 0) expandTools();
      // Same as paste: attaching re-renders the paperclip and recomputes its
      // own disabled state, so the running lock is applied again on top.
      if (ws.isRunning) ws.setToolsDisabled(true);
    })();
  });

  // A drag can also end OUTSIDE the chat box (dropped elsewhere, or cancelled
  // with Escape). The cleanup is registered ONCE for the whole document (see
  // clearAllDropHover below), not here: this builder runs again for every
  // rebuilt panel, and a listener per panel would pile up.

  btnSkills.addEventListener('click', () => {
    window.axle.getSkills(modelName);
  });

  btnReload.addEventListener('click', () => {
    window.axle.reload(modelName);
  });

  btnClear.addEventListener('click', () => {
    // Empty the rendered log first (see clearChatLogView), then ask the agent
    // to reset its own history - the two halves of 'Clear the chat log'.
    clearChatLogView(ws);
    window.axle.clear(modelName);
  });

  // 'Collapse all' handler. It does NOT touch the DOM structure itself: every
  // finished turn already owns a .message-shrink-btn whose click handler owns
  // that turn's collapse state (the collapsed set and its note). Driving those
  // buttons keeps a single implementation of the folding logic and cannot
  // leave a stale 'N messages collapsed' note behind.
  btnCollapseAll.addEventListener('click', () => {
    const toggles = Array.from(
      chatLog.querySelectorAll('.message-shrink-btn')
    ) as HTMLButtonElement[];

    // Collapse-only: every turn that is still EXPANDED (glyph '\u2212', see
    // attachShrinkButtonTo) is folded. Turns already folded ('+') are skipped
    // because clicking their toggle would flip them back OPEN instead.
    for (const b of toggles) {
      if (b.textContent === '\u2212') {
        b.click();
      }
    }
  });

  // The 'Change Dir' flow was moved to the right-dock 'Files' tab; its
  // handler is registered in setupRightWorkspace() via
  // setFilesChangeDirHandler(), which opens the folder chooser and applies
  // the chosen directory to the ACTIVE model (see changeActiveDir below).

  // On startup, load and display the persisted working directory.
  window.axle.getWorkingDir(modelName).then(dir => {
    dirLabel.textContent = dir || '';
  }).catch(() => {
    dirLabel.textContent = '';
  });

  return ws;
}

/**
 * Destroy and rebuild all MODEL workspace panels from the current `models`
 * list. If a config panel is currently open it is preserved and re-appended so
 * the add-LLM tab is not lost while rebuilding.
 */
function buildAllWorkspaces(): void {
  // INCREMENTAL rebuild. A workspace panel is EXPENSIVE and STATEFUL: it owns
  // its own chat-log DOM node (see buildWorkspace), its Send/Stop button, its
  // attachment button/popover and its input listeners. Wiping `workspaces` and
  // rebuilding every panel from scratch therefore DESTROYED the conversation
  // of every other model, which is exactly what made adding a new model (or
  // activating an inactive one) clear the existing tabs. Instead, KEEP the
  // panel of every model that still exists and only build the genuinely new
  // ones.
  const live = new Set(models.map((m) => m.name));

  // Drop the panels of models that were DELETED (or renamed): their DOM goes
  // away together with their pending attachments, so no stale state and no
  // leaked object URL survives.
  for (const [name, ws] of Array.from(workspaceMap.entries())) {
    if (live.has(name)) continue;
    ws.panel.remove();
    forgetMessageReveal(ws.chatLog);
    workspaceMap.delete(name);
    clearPastedImages(name);
  }

  // Only when nothing survived (first build, or every model was removed) is
  // there no per-model state left to preserve, so the whole registry can be
  // dropped. Doing this unconditionally would also revoke the pending object
  // URLs of the models that are still open.
  if (workspaceMap.size === 0) {
    clearAllAttachments();
    clearAllPrevRespIds();
  }

  for (const model of models) {
    let ws = workspaceMap.get(model.name);
    if (!ws) {
      ws = buildWorkspace(model);
      workspaceMap.set(model.name, ws);
    }
    // Re-appending a node that is already a child MOVES it; it never re-creates
    // it. This keeps the panel order identical to `models` while leaving every
    // surviving chat log untouched. The open config panel is no longer at risk
    // either, because `workspaces.innerHTML` is never cleared here.
    workspaces.appendChild(ws.panel);
  }
}

/** Route a broadcast to the matching model's OWN chat-log. */
function handleResponse(data: AxleBroadcast): void {
  const modelName = data.modelName ?? currentModelName ?? undefined;
  if (!modelName) return;

  const ws = workspaceMap.get(modelName);
  if (!ws) return; // Unknown model: ignore gracefully.

  // Control signal: the agent tells us whether its continuous task loop is
  // running. This does NOT belong in the chat log; it only toggles the Stop
  // button (enabled while running, disabled while idle).
  if (data.signal === 'state') {
    // While the conduit reports 'running' the Send button doubles as the
    // Stop button: its label becomes 'Stop' and it is tinted light orange.
    // When the conduit reports 'idle' it reverts to 'Send' with its normal
    // color. The button is NEVER disabled -- it must stay clickable so the
    // running task loop can be stopped with the mouse.
    const running = data.message === 'running';
    ws.isRunning = running;
    // Icon, `stop-mode` tint and tooltip all move together, so the swap has
    // ONE home (applySendButtonMode) instead of three assignments here.
    applySendButtonMode(ws.btnSend, running);

    // The input-tools row (attachments, token usage, previous response id,
    // skills, reload, collapse-all, clear) acts on the conversation the agent
    // is currently mutating, so it is locked for as long as the loop runs and
    // unlocked the moment the agent reports 'idle'. The Send button is the one
    // control that stays clickable - it doubles as Stop.
    ws.setToolsDisabled(running);

    // The turn just finished: surface the floating 'jump to an earlier user
    // message' button and give the newest user message its collapse toggle.
    // While the loop is running neither belongs on screen (and Send already
    // hid them), so they are cleared in that case.
    if (running) {
      hideScrollToUser(ws);
      // A NEW turn is streaming, so fold away every reply block that already
      // existed: the log then shows the fresh turn instead of the accumulated
      // answer history, which is what keeps a long session readable. Blocks the
      // user collapsed by hand are skipped by the state check inside the
      // helper. The turn that just FINISHED is folded HERE, not at its own
      // completion, so its answer stays open until the next turn supersedes it.
      collapseAllReplies(ws.chatLog);
    } else {
      showScrollToUser(ws);
      // The turn is at rest, so its messages become manageable: the newest user
      // message earns its collapse toggle and every bubble of the finished turn
      // earns the pair delete button. Both are permanent from here on - the
      // helpers are idempotent and nothing removes them once granted.
      attachShrinkButton(ws.chatLog);
      attachDeleteButtons(ws.chatLog);

      // A LONG conversation is the one exception to 'stay expanded': past the
      // threshold below the flat log stops being readable, so every block is
      // folded at once - the turn that just finished included. Each note still
      // names what was asked and how its turn ended, so nothing is lost.
      // The agent reports the turn count of the latest conversation in
      // `misc.turns` as a STRING (see agent.ts), hence the numeric conversion
      // before the comparison.
      const turns = Number(data.misc?.turns ?? '');
      if (Number.isFinite(turns) && turns > 10) {
        collapseAllReplies(ws.chatLog);
      }

      // Otherwise deliberately NOT collapsed: a turn that just finished stays
      // expanded so its answer is readable; the fold happens when the NEXT turn
      // starts running (see the `running` branch above). Collapsing on
      // completion would hide the very answer the user is waiting for.

      // The turn is at rest, so the session it was just appended to can be
      // listed: refresh the Sessions tab so the ACTIVE session of the agent
      // shows up in it (a session that recorded nothing yet stays hidden by
      // the tab itself). refreshRightTab routes to that tab's refresh(), which
      // reloads ONLY while the tab is visible - so this is a no-op when
      // another dock tab (or no tab) is active.
      refreshRightTab(SESSIONS_TAB_ID);
    }
    return;
  }

  // Resolve an image source FIRST for this broadcast. Two cases can produce
  // an image:
  //   1) the model/responses flow, which sends format='image' with the base64
  //      payload (or a ready data: URL) in `message`;
  //   2) a file-read flow, which forwards a ready-to-embed `data:image/...`
  //      URI in the sidecar `content` slot -- this covers raster images AND
  //      SVG (read as text but embeddable as an image).
  let imageSrc: string | null = null;
  if (data.format === 'image' || data.format === 'svg') {
    const sidecar = data.content ?? '';

    if (data.format === 'svg') {
      // For data.format === 'svg' the SVG source is carried in the sidecar
      // `content` (falling back to `message`). A payload that already is a
      // ready-to-embed data: URI is passed through untouched. Raw markup is
      // normalised and embedded as an <img>-compatible data: URI. A browser
      // refuses to rasterise an SVG served through <img> when the root <svg>
      // element lacks the SVG namespace, so we guarantee `xmlns` is present;
      // encodeURIComponent is REQUIRED because an unencoded '#' (fill/stroke
      // colours) would be read as a URL fragment and truncate the picture.
      const svgRaw = sidecar || data.message || '';
      if (svgRaw) {
        if (svgRaw.startsWith('data:')) {
          imageSrc = svgRaw;
        } else if (svgRaw.trim().startsWith('<')) {
          let svg = svgRaw.trim();
          const svgIdx = svg.toLowerCase().indexOf('<svg');
          if (svgIdx >= 0) {
            const end = svg.indexOf('>', svgIdx);
            const openTag = end >= 0 ? svg.slice(svgIdx, end) : svg.slice(svgIdx);
            if (!/xmlns/i.test(openTag)) {
              svg = svg.slice(0, svgIdx) + '<svg xmlns="http://www.w3.org/2000/svg"' + svg.slice(svgIdx + 4);
            }
          }
          imageSrc = 'data:image/svg+xml;utf8,' + encodeURIComponent(svg);
        } else {
          imageSrc = 'data:image/svg+xml;base64,' + svgRaw.replace(/\s+/g, '');
        }
      }
    } else {
      // Raster image: `content` already holds the finished data: URI / base64.
      imageSrc = sidecar || null;
    }
  }

  // Text bubble. For data.format === 'svg' the picture rendered below IS the
  // message: never also dump the SVG source into the chat log, otherwise the
  // same content is shown twice (once as escaped source, once as the picture).
  // The escaped source is still shown when no picture could be built, so a
  // broken payload is never silently swallowed.
  if (data.message && !(data.format === 'svg' && imageSrc)) {
    // `content` is fused into `misc` so renderMessageInto can use it without a
    // new parameter: an 'exec_action' message keeps its one-line caption in the
    // body and reveals this payload as a tooltip on hover.
    renderMessageInto(ws.chatLog, 'broadcast', data.message, data.format, data.signal ?? '', modelName, { ...(data.misc ?? {}), content: data.content ?? ''}, data.id ?? '');

    // A message that reports a created file (a skill such as file-creator, or
    // a folder-creator) carries the path in misc.created. Reveal and select
    // that entry in the Files tab from THIS very bubble, so the file the agent
    // just wrote is visible where the user is reading about it.
    const createdPath = data.misc?.created;
    if (typeof createdPath === 'string' && createdPath) {
      void highlightFile(createdPath);
    }
  }

  // Render the image as a chat message bubble IDENTICAL to a user-sent image:
  // the same .message bubble (header/time/divider/body), the same .chat-image
  // scaled to the chat window, and click-to-enlarge via the overlay. A Save
  // button is overlaid on the image (hover-revealed) so the image can still be
  // written into the working directory.
  if (imageSrc) {
    const src: string = imageSrc;

    const imgMsg = document.createElement('div');
    imgMsg.className = 'message broadcast image-message';
    // Same message id as the text bubble of this protocol message, so the
    // picture can be traced back to the turn that produced it.
    if (data.id) {
      imgMsg.dataset.messageId = data.id;
      // The pair delete button is granted with the rest of the turn when the
      // state arrives (see attachDeleteButtons), exactly like the collapse
      // toggle - an image bubble is part of the same request/response pair.
    }
    const imgTime = new Date().toLocaleTimeString();
    imgMsg.innerHTML = `
      <div class="message-header">
        <span class="time">${imgTime}</span>
      </div>
      <div class="message-divider"></div>
      <div class="message-body"></div>
    `;

    const imgBody = imgMsg.querySelector('.message-body') as HTMLElement;

    // Wrap the image so the Save button can be absolutely positioned over it.
    const wrap = document.createElement('div');
    wrap.className = 'chat-image-wrap';

    const img = document.createElement('img');
    img.className = 'chat-image';
    img.src = src;
    img.alt = 'image';
    img.title = 'Click to enlarge';
    img.style.cursor = 'pointer';
    // Clicking the IMAGE enlarges it (the Save button stops propagation).
    img.addEventListener('click', () => showImageOverlay(src, ''));

    // ---- Inline "save image" name editor -------------------------------
    // Helpers used by the Save editor below. They live in this block so they
    // travel with the image that owns them.

    /** Map the media type of an image data: URI to a file extension. */
    function imageExtFromSrc(dataUrl: string): string {
      const m = /^data:image\/([a-zA-Z0-9.+-]+)[;,]/.exec(dataUrl || '');
      const sub = (m ? m[1] : '').toLowerCase();
      if (sub === 'jpeg' || sub === 'jpg') return '.jpg';
      if (sub === 'svg+xml' || sub === 'svg') return '.svg';
      if (sub === 'png') return '.png';
      if (sub === 'gif') return '.gif';
      if (sub === 'webp') return '.webp';
      if (sub === 'bmp') return '.bmp';
      if (sub === 'x-icon' || sub === 'vnd.microsoft.icon') return '.ico';
      if (sub === 'tiff') return '.tiff';
      if (sub === 'avif') return '.avif';
      return '.png';
    }

    /** 'YYYYMMDD-HHMMSS' timestamp used in the default image file name. */
    function timestampForFileName(d: Date): string {
      const p = (n: number): string => String(n).padStart(2, '0');
      return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
        '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    }

    /** Pre-filled name shown in the editor: image-<timestamp>.<ext> */
    function defaultImageFileName(dataUrl: string): string {
      return 'image-' + timestampForFileName(new Date()) + imageExtFromSrc(dataUrl);
    }

    /**
     * Turn whatever the user typed into a plain file name for the working
     * directory: no directory part, no characters that are illegal on
     * Windows/POSIX file systems, no leading dots, and always carrying an
     * image extension.
     */
    function normalizeImageFileName(raw: string, dataUrl: string): string {
      let name = raw.replace(/^.*[\\/]/, '');
      name = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '');
      name = name.replace(/^\.+/, '').trim();
      if (!name) name = defaultImageFileName(dataUrl);
      if (!/\.(png|jpe?g|gif|svg|webp|bmp|ico|tiff?|avif)$/i.test(name)) {
        name += imageExtFromSrc(dataUrl);
      }
      return name;
    }

    const saveBtn = document.createElement('button');
    saveBtn.className = 'chat-image-save';
    saveBtn.type = 'button';
    saveBtn.textContent = 'Save';
    saveBtn.title = 'Save this image into the working directory';

    /**
     * Replace the Save button with an inline editor: a file-name input with a
     * confirm button immediately to its RIGHT and an error line underneath.
     * Pressing Enter in the input or clicking the confirm button saves the
     * image into the model's working directory; Escape cancels. If a file with
     * the same name already exists there the save FAILS (nothing is
     * overwritten) and the editor stays open showing the conflict.
     */
    const openSaveEditor = (): void => {
      // Never open a second editor on the same image.
      if (wrap.querySelector('.chat-image-save-editor')) return;

      // The Save button is REPLACED by the editor while it is open.
      saveBtn.style.display = 'none';

      const editor = document.createElement('div');
      editor.className = 'chat-image-save-editor';
      editor.style.cssText = 'display:flex; align-items:center; gap:4px; flex-wrap:wrap;';
      // Clicks inside the editor must never reach the image (which would open
      // the full-screen overlay and swallow the interaction).
      editor.addEventListener('click', (e: MouseEvent) => { e.stopPropagation(); });

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.className = 'chat-image-save-name';
      nameInput.value = defaultImageFileName(src);
      nameInput.title = 'Image file name (saved into the working directory)';

      // Confirm button: a check mark to the RIGHT of the input. Its look comes
      // from .chat-image-save-confirm (styles.css) so it follows the app theme.
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'chat-image-save-confirm';
      confirmBtn.textContent = '✓';
      confirmBtn.title = 'Confirm the name and save the image (Enter)';

      // Cancel button: an X to the RIGHT of the confirm button. Closes the
      // editor without saving and restores the Save button.
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'chat-image-save-cancel';
      cancelBtn.textContent = '✕';
      cancelBtn.title = 'Cancel (Escape)';

      const errorLine = document.createElement('div');
      errorLine.className = 'chat-image-save-error';

      let saving = false;

      const closeEditor = (): void => {
        editor.remove();
        saveBtn.style.display = '';
      };

      const showError = (msg: string): void => {
        errorLine.textContent = msg;
        nameInput.focus();
        try { nameInput.select(); } catch { /* ignore */ }
      };

      // Save under the typed name. An existing file makes the save FAIL.
      const doSave = async (): Promise<void> => {
        if (saving) return;

        const raw = nameInput.value.trim();
        if (!raw) {
          showError('Please enter a file name.');
          return;
        }
        const fileName = normalizeImageFileName(raw, src);

        saving = true;
        confirmBtn.disabled = true;
        errorLine.textContent = '';

        try {
          // 1) A name conflict must make the save fail: check the working
          //    directory (case-insensitive) BEFORE writing anything.
          let dir = '';
          try {
            dir = await window.axle.getWorkingDir(modelName);
          } catch (e) {
            console.warn('[axle] getWorkingDir failed:', e);
            dir = '';
          }

          if (dir) {
            let existing: { name: string; type: 'file' | 'folder' }[] = [];
            try {
              existing = await window.axle.listEntries(dir);
            } catch (e) {
              console.warn('[axle] listEntries failed:', e);
              existing = [];
            }
            const target = fileName.toLowerCase();
            if (existing.some((entry) => entry.name.toLowerCase() === target)) {
              showError('"' + fileName + '" already exists in the working directory.');
              return;
            }
          }

          // 2) Ask the main process to write the file under that name.
          // Images (SVG included) are written with fs, so only a LOCAL highlighted
          // folder can be honoured; a remote highlight yields undefined and the
          // save falls back to the working directory (main reports the remote
          // case with its own message).
          const saveTarget = highlightedSaveTarget('local');
          const res = await window.axle.saveImage(src, modelName, fileName, saveTarget);
          if (!res || !res.ok) {
            console.warn('[axle] Save image failed:', res?.error);
            showError(res?.error || 'Failed to save "' + fileName + '".');
            return;
          }

          // 3) Success: close the editor and briefly report it on the button.
          console.log('[axle] Image saved:', res.path);
          closeEditor();
          // Reveal and select the saved image in the Files tab, exactly like a
          // file created by the file-creator skill or by Paste.
          if (res.path) {
            void highlightFile(res.path);
          }
          saveBtn.textContent = 'Saved';
          setTimeout(() => { saveBtn.textContent = 'Save'; }, 1500);
        } catch (e) {
          console.error('[axle] Save image error:', e);
          showError('Failed to save the image.');
        } finally {
          saving = false;
          confirmBtn.disabled = false;
        }
      };

      // Confirm button (to the RIGHT of the input) triggers the save.
      confirmBtn.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        void doSave();
      });

      // Cancel button (to the RIGHT of the confirm button) closes the editor
      // without saving and restores the Save button.
      cancelBtn.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        closeEditor();
      });

      // Enter confirms; Escape cancels and restores the Save button.
      nameInput.addEventListener('keydown', (e: KeyboardEvent) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          void doSave();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeEditor();
        }
      });

      // The confirm (check mark) and cancel (X) buttons live in ONE row that
      // never wraps internally, so they always render on the same line. The
      // editor itself may wrap: the input takes the first line and this row
      // follows it when the image (and therefore the editor) is narrow, but
      // the two buttons are never split apart.
      const actionsRow = document.createElement('div');
      actionsRow.className = 'chat-image-save-actions';
      actionsRow.appendChild(confirmBtn);
      actionsRow.appendChild(cancelBtn);

      editor.appendChild(nameInput);
      editor.appendChild(actionsRow);
      editor.appendChild(errorLine);
      wrap.appendChild(editor);

      nameInput.focus();
      try { nameInput.select(); } catch { /* ignore */ }
    };

    // Do not let the Save click bubble up to the image (which would enlarge).
    saveBtn.addEventListener('click', (ev: MouseEvent) => {
      ev.stopPropagation();
      openSaveEditor();
    });

    wrap.appendChild(img);
    wrap.appendChild(saveBtn);
    imgBody.appendChild(wrap);

    // Match the user-image sizing: show at ORIGINAL size but cap the width to
    // the message width and the height to the visible chat-log height. These
    // inline styles override the scoped `.chat-image-wrap .chat-image` 320px
    // clamp so the conduit image scales exactly like a user-sent image.
    // Sized BEFORE the bubble joins the log, so its final height is already
    // known: a queued bubble must never resize when it pops in.
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    img.style.maxHeight = Math.max(0, ws.chatLog.clientHeight) + 'px';

    // Hand the finished bubble to the reveal queue like every other message, so
    // an image that arrives together with text pops in AFTER it instead of
    // appearing over it in the same frame.
    enqueueMessage(ws.chatLog, imgMsg);
  }

}

/**
 * Build a form group (label + input) and return { group, input }.
 */
function makeField(labelText: string, type: string, placeholder: string): { group: HTMLElement; input: HTMLInputElement } {
  const group = document.createElement('div');
  group.className = 'form-group';
  const label = document.createElement('label');
  label.textContent = labelText;
  const input = document.createElement('input');
  input.type = type;
  input.placeholder = placeholder;
  group.appendChild(label);
  group.appendChild(input);
  return { group, input };
}

/** Values collected from a model configuration form. */
interface ModelFormValues {
  name: string;
  url: string;
  key: string;
  model: string;
  skillsFolder: string;
  responses: boolean;
}

/** Options accepted by buildModelForm(). */
interface ModelFormOptions {
  /** Initial field values: edit mode pre-fills the existing configuration. */
  values?: Partial<ModelConfig>;
  /**
   * When true the Name field is rendered READ-ONLY. The model name is the
   * immutable key of the configuration, so the edit dialog locks it while
   * every other setting stays editable.
   */
  lockName?: boolean;
  /** Label of the submit button ('Add LLM' for the new page, 'Save' to edit). */
  submitLabel?: string;
  /** Extra buttons rendered to the RIGHT of Submit (e.g. Cancel). */
  extraActions?: HTMLElement[];
  /** Invoked on submit with the collected values; may be async. */
  onSubmit: (values: ModelFormValues) => Promise<void> | void;
}

/** The parts of a built model form its caller may need to reach. */
interface ModelFormHandle {
  form: HTMLFormElement;
  submitBtn: HTMLButtonElement;
  /** Show an inline message under the actions (error styling when isError). */
  setStatus: (message: string, isError?: boolean) => void;
}

/**
 * Build the model configuration form shared by the 'New LLM' page and the
 * per-tab edit dialog. It renders exactly the same fields in both places:
 * Name, Base URL, Model, API Key, Skills folder and the Responses API toggle,
 * plus a Submit button and an optional row of extra actions.
 *
 * The 'Model' input carries a chevron button: clicking it asks the MAIN
 * process to list the models the configured Base URL exposes (the
 * OpenAI-compatible /v1/models endpoint, authenticated with the API key in
 * this very form) and shows them as a pick list, so an exact model id never
 * has to be typed by hand. Loading and error states are rendered inside the
 * same menu.
 */
function buildModelForm(options: ModelFormOptions): ModelFormHandle {
  const { values, lockName, onSubmit } = options;

  const form = document.createElement('form');
  form.className = 'config-form';

  const nameField = makeField('Name', 'text', 'e.g. my-llm');
  const urlField = makeField('Base URL', 'text', 'https://api.example.com/v1');
  const keyField = makeField('API Key', 'password', 'sk-...');
  const skillsField = makeField('Skills folder', 'text', 'skills');

  nameField.input.value = values?.name ?? '';
  urlField.input.value = values?.url ?? '';
  keyField.input.value = values?.key ?? '';
  skillsField.input.value = values?.skillsFolder ?? '';

  // In edit mode the name is the immutable KEY of the configuration: it is
  // displayed but cannot be changed (hence readOnly plus a short hint).
  if (lockName) {
    nameField.input.readOnly = true;
    nameField.input.tabIndex = -1;
    nameField.input.classList.add('locked-input');
    nameField.input.title = 'The model name cannot be changed.';
    nameField.group.classList.add('locked-field');

    const lockHint = document.createElement('span');
    lockHint.className = 'field-hint';
    lockHint.textContent = 'The name cannot be changed.';
    nameField.group.appendChild(lockHint);
  }

  // ---- Model field: text input + drop-down chevron ----
  const modelGroup = document.createElement('div');
  modelGroup.className = 'form-group';

  const modelLabel = document.createElement('label');
  modelLabel.textContent = 'Model';

  const modelWrap = document.createElement('div');
  modelWrap.className = 'model-input-wrap';

  const modelInput = document.createElement('input');
  modelInput.type = 'text';
  modelInput.placeholder = 'model-name-here';
  modelInput.value = values?.model ?? '';

  const modelToggle = document.createElement('button');
  modelToggle.type = 'button';
  modelToggle.className = 'model-input-toggle';
  modelToggle.textContent = '\u25BE'; // small down-pointing triangle
  modelToggle.title = 'Load the models available at the Base URL';
  modelToggle.setAttribute('aria-label', 'Load available models');

  const modelMenu = document.createElement('div');
  modelMenu.className = 'model-menu hidden';

  modelWrap.appendChild(modelInput);
  modelWrap.appendChild(modelToggle);
  modelWrap.appendChild(modelMenu);

  modelGroup.appendChild(modelLabel);
  modelGroup.appendChild(modelWrap);

  // Responses API checkbox
  const respGroup = document.createElement('div');
  respGroup.className = 'form-group checkbox-group';
  const respLabel = document.createElement('label');
  const respInput = document.createElement('input');
  respInput.type = 'checkbox';
  respInput.checked = Boolean(values?.responses);
  respLabel.appendChild(respInput);
  respLabel.appendChild(document.createTextNode(' Use Responses API'));
  respGroup.appendChild(respLabel);

  // Inline status line (validation / save errors)
  const statusLine = document.createElement('div');
  statusLine.className = 'config-status';

  const setStatus = (message: string, isError = false): void => {
    statusLine.textContent = message;
    statusLine.classList.toggle('error', Boolean(message) && isError);
  };

  // Actions row: submit + caller-supplied extra actions (e.g. Cancel).
  const submitBtn = document.createElement('button');
  submitBtn.type = 'submit';
  submitBtn.textContent = options.submitLabel ?? 'Add LLM';

  const actions = document.createElement('div');
  actions.className = 'config-actions';
  actions.appendChild(submitBtn);
  for (const extra of options.extraActions ?? []) {
    actions.appendChild(extra);
  }

  form.appendChild(nameField.group);
  form.appendChild(urlField.group);
  form.appendChild(modelGroup);
  form.appendChild(keyField.group);
  form.appendChild(skillsField.group);
  form.appendChild(respGroup);
  form.appendChild(actions);
  form.appendChild(statusLine);

  // ---- Model pick list behaviour ----
  const closeModelMenu = (): void => {
    modelMenu.classList.add('hidden');
    modelMenu.innerHTML = '';
  };

  /** Render a single non-interactive row (loading / error message). */
  const showModelMenuMessage = (text: string, isError: boolean): void => {
    modelMenu.innerHTML = '';
    const row = document.createElement('div');
    row.className = 'model-menu-message' + (isError ? ' error' : '');
    row.textContent = text;
    modelMenu.appendChild(row);
    modelMenu.classList.remove('hidden');
  };

  /** Fetch the available models and render them as a pick list. */
  const loadModels = async (): Promise<void> => {
    // Second click on the chevron closes an already-open menu.
    if (!modelMenu.classList.contains('hidden')) {
      closeModelMenu();
      return;
    }

    const url = urlField.input.value.trim();
    if (!url) {
      showModelMenuMessage('Enter the Base URL first.', true);
      return;
    }

    // Loading state: the chevron is disabled and the menu reports progress.
    modelToggle.disabled = true;
    modelToggle.classList.add('loading');
    showModelMenuMessage('Loading models...', false);

    try {
      const res = await window.axle.listModels(url, keyField.input.value.trim());
      if (!res || !res.ok || !res.models || res.models.length === 0) {
        showModelMenuMessage((res && res.error) || 'No models are available.', true);
        return;
      }

      const current = modelInput.value.trim();
      modelMenu.innerHTML = '';
      for (const id of res.models) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'model-menu-item' + (id === current ? ' selected' : '');
        item.textContent = id;
        item.title = id;
        item.addEventListener('click', (ev: MouseEvent) => {
          ev.stopPropagation();
          modelInput.value = id;
          closeModelMenu();
        });
        modelMenu.appendChild(item);
      }
      modelMenu.classList.remove('hidden');
    } catch (e) {
      console.error('[axle] Failed to list models:', e);
      showModelMenuMessage('Failed to load the model list.', true);
    } finally {
      modelToggle.disabled = false;
      modelToggle.classList.remove('loading');
    }
  };

  modelToggle.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    void loadModels();
  });

  // Clicking anywhere outside the model field closes the pick list.
  document.addEventListener('click', (e: MouseEvent) => {
    if (modelMenu.classList.contains('hidden')) return;
    if (modelWrap.contains(e.target as Node)) return;
    closeModelMenu();
  });

  // ---- Submit ----
  form.addEventListener('submit', async (e: Event) => {
    e.preventDefault();
    setStatus('');

    const collected: ModelFormValues = {
      name: nameField.input.value.trim(),
      url: urlField.input.value.trim(),
      key: keyField.input.value.trim(),
      model: modelInput.value.trim(),
      skillsFolder: skillsField.input.value.trim(),
      responses: respInput.checked,
    };

    if (!collected.name || !collected.model || !collected.url || !collected.key) {
      setStatus('Name, Model, Base URL and API Key are all required.', true);
      return;
    }

    submitBtn.disabled = true;
    try {
      await onSubmit(collected);
    } catch (err) {
      console.error('[axle] Failed to save the model configuration:', err);
      setStatus('Failed to save the configuration.', true);
    } finally {
      submitBtn.disabled = false;
    }
  });

  return { form, submitBtn, setStatus };
}


// ---- Per-model edit dialog ----

/**
 * The single floating edit dialog. Only ONE dialog may exist at a time:
 * opening another (or switching/closing a tab) destroys the previous one.
 */
let editDialog: HTMLElement | null = null;

/** Escape closes the edit dialog. */
function onEditDialogKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    closeEditDialog();
  }
}

/**
 * The document-level 'click outside' listener armed by the OPEN dialog, or null
 * when none is armed. Tracking it here (instead of leaving it only inside the
 * closure that installed it) lets closeEditDialog() always detach it: the
 * dialog can now be replaced from WITHIN itself -- the Copy button of the edit
 * dialog opens the copy dialog -- and the old dialog's stale listener would
 * otherwise close the freshly opened dialog on its first outside click.
 */
let editDialogOutsideClick: ((ev: MouseEvent) => void) | null = null;

/**
 * Close and destroy the floating edit dialog, releasing the document-level
 * listeners it installed.
 */
function closeEditDialog(): void {
  document.removeEventListener('keydown', onEditDialogKeydown);
  if (editDialogOutsideClick) {
    document.removeEventListener('click', editDialogOutsideClick);
    editDialogOutsideClick = null;
  }
  if (editDialog) {
    editDialog.remove();
    editDialog = null;
  }
}

/**
 * Position the dialog as a popover just BELOW the tab that opened it (or in
 * the top-left corner when no anchor is given), keeping it fully inside the
 * viewport: a dialog opened near the right edge is shifted left instead of
 * overflowing.
 */
function positionEditDialog(dialog: HTMLElement, anchor?: HTMLElement): void {
  const width = 380;
  const margin = 8;

  let left = margin;
  let top = margin;

  if (anchor && anchor.isConnected) {
    const rect = anchor.getBoundingClientRect();
    left = rect.left;
    top = rect.bottom + 4;
  }

  const maxLeft = window.innerWidth - width - margin;
  if (left > maxLeft) left = Math.max(margin, maxLeft);
  if (left < margin) left = margin;
  if (top < margin) top = margin;

  dialog.style.width = width + 'px';
  dialog.style.left = left + 'px';
  dialog.style.top = top + 'px';
}

/**
 * Dialog mode.
 *
 *   'edit' -- edit an EXISTING model: the Name field is LOCKED (the model name
 *             is the immutable key of the configuration) and the submit button
 *             saves through the axle:updateModel IPC handler.
 *   'copy' -- create a NEW model from an existing one: every value is copied
 *             from the source model, but the Name field starts EMPTY and stays
 *             editable so the user names the new entry; the submit button
 *             creates it through the axle:addModel IPC handler.
 */
type ModelDialogMode = 'edit' | 'copy' | 'create';

/**
 * Open the floating model dialog.
 *
 * Every mode renders the SAME form as the 'New LLM' page (buildModelForm), so
 * the places cannot drift apart; see ModelDialogMode for the differences
 * between editing, copying and creating a model.
 */
function openModelDialog(mode: ModelDialogMode, modelName: string, anchor?: HTMLElement): void {
  const isCopy = mode === 'copy';
  const isCreate = mode === 'create';

  // Never stack dialogs: a new click replaces the open one.
  closeEditDialog();

  // CREATE mode has NO source model: the dialog starts from an EMPTY form.
  const source =
    allModels.find((m) => m.name === modelName) ??
    models.find((m) => m.name === modelName);

  if (!source && !isCreate) {
    console.warn('[axle] ' + (isCopy ? 'Copy' : 'Edit') + ': unknown model:', modelName);
    return;
  }

  // Initial field values: EMPTY when creating, otherwise the source model
  // (with the Name blanked out for a copy). Narrowing on `source` also keeps
  // the spread below type-safe.
  const initialValues: Partial<ModelConfig> = source
    ? (isCopy ? { ...source, name: '' } : source)
    : {};

  const dialog = document.createElement('div');
  dialog.className = 'edit-dialog';
  // The model name only exists for the edit / copy modes.
  if (!isCreate) dialog.dataset.model = modelName;
  dialog.dataset.mode = mode;
  // Clicks inside the dialog must never reach the outside-click handler below
  // (which would immediately close it again).
  dialog.addEventListener('click', (e: MouseEvent) => { e.stopPropagation(); });

  // Header: title + close (×).
  const header = document.createElement('div');
  header.className = 'edit-dialog-header';

  const title = document.createElement('span');
  title.className = 'edit-dialog-title';
  title.textContent = isCreate
    ? 'New LLM Configuration'
    : isCopy
      ? 'Copy LLM Configuration'
      : 'Edit LLM Configuration';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'edit-dialog-close';
  closeBtn.textContent = '\u00d7';
  closeBtn.title = 'Close (Escape)';
  closeBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    closeEditDialog();
  });

  header.appendChild(title);
  header.appendChild(closeBtn);
  dialog.appendChild(header);

  // Cancel button rendered next to Save / Add LLM.
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'config-cancel';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    closeEditDialog();
  });

  // Action row, left to right: Save / Add LLM, Cancel, Copy.
  const extraActions: HTMLElement[] = [cancelBtn];

  // EDIT mode only: a 'Copy' button so the ACTIVE model can be duplicated
  // straight from its edit dialog, without closing the tab first. It reuses the
  // EXACT behaviour of the Copy button the '+ Add' menu offers for INACTIVE
  // models: openCopyDialog() opens the same dialog as this one but with the
  // NAME empty and every other value pre-filled, and confirming adds a NEW
  // model through axle:addModel. Opening it closes this dialog (openModelDialog
  // destroys any previous dialog) and re-anchors the popover to the SAME tab,
  // so it appears exactly where this dialog did.
  //
  // COPY and CREATE deliberately get NO copy button: copying an existing model
  // is meaningless when creating one from scratch, and in copy mode the user
  // is already creating a duplicate.
  if (mode === 'edit') {
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'config-copy';
    copyBtn.textContent = 'Copy';
    copyBtn.title = 'Copy ' + modelName + ' to a new LLM';
    copyBtn.setAttribute('aria-label', 'Copy ' + modelName + ' to a new LLM');
    copyBtn.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      openCopyDialog(modelName, anchor);
    });
    extraActions.push(copyBtn);
  }

  let handle: ModelFormHandle | null = null;
  handle = buildModelForm({
    // CREATE starts from an entirely EMPTY form; COPY starts from a full copy
    // of the source model except the NAME, which is left EMPTY so the user
    // names the new model before it is created; EDIT pre-fills everything.
    values: initialValues,
    // Only EDIT locks the name: it is the immutable key of an existing config.
    lockName: mode === 'edit',
    submitLabel: mode === 'edit' ? 'Save' : 'Add LLM',
    extraActions,
    onSubmit: async (values) => {
      // COPY and CREATE BOTH add a brand-new model through axle:addModel; only
      // EDIT updates the existing entry (see the update branch below).
      if (isCopy || isCreate) {
        const name = values.name.trim();
        if (!name) {
          handle?.setStatus('Please enter a name for the new model.', true);
          return;
        }

        // A model name is the unique key of a configuration: refuse to create
        // a second entry with a name that is already taken.
        const taken =
          allModels.some((m) => m.name === name) || models.some((m) => m.name === name);
        if (taken) {
          handle?.setStatus('A model named "' + name + '" already exists.', true);
          return;
        }

        try {
          await window.axle.addModel({
            name,
            url: values.url,
            key: values.key,
            model: values.model,
            skillsFolder: values.skillsFolder || 'skills',
            responses: values.responses,
          });

          models = await window.axle.getActiveModels();
          allModels = await window.axle.getModels();
        } catch (err) {
          console.error('[axle] Failed to add the model configuration:', err);
          handle?.setStatus('Failed to save the configuration.', true);
          return;
        }

        closeEditDialog();
        // A brand-new model needs its own workspace panel: rebuild the
        // workspaces, re-render the tabs and switch to the newly created model.
        buildAllWorkspaces();
        renderTabs();
        switchToModel(name);
        return;
      }

      try {
        // The NAME is deliberately NOT sent: the main process keys the update
        // on it and refuses to rename an existing entry.
        await window.axle.updateModel(modelName, {
          url: values.url,
          key: values.key,
          model: values.model,
          skillsFolder: values.skillsFolder || 'skills',
          responses: values.responses,
        });

        models = await window.axle.getActiveModels();
        allModels = await window.axle.getModels();
      } catch (err) {
        console.error('[axle] Failed to update the model configuration:', err);
        handle?.setStatus('Failed to save the configuration.', true);
        return;
      }

      // Saving a configuration makes the main process CLEAR and REBUILD this
      // model's agent (see replaceAgent in src/main.ts), so the backend
      // history is gone. Empty the rendered chat to match - otherwise the old
      // conversation would stay on screen while the agent behind it is new.
      const editedWs = workspaceMap.get(modelName);
      if (editedWs) {
        clearChatLogView(editedWs);
      }

      closeEditDialog();
      // Model settings do not change the panel layout, but the tab list is
      // re-rendered so anything derived from the configuration stays in sync.
      renderTabs();
    },
  });

  dialog.appendChild(handle.form);

  // Attach to <body> and float it (position: fixed) so the tab bar's overflow
  // cannot clip the popover.
  document.body.appendChild(dialog);
  editDialog = dialog;
  positionEditDialog(dialog, anchor);

  document.addEventListener('keydown', onEditDialogKeydown);

  // In CREATE and COPY modes focus the (empty) Name field so a name can be
  // typed at once; the Name input is the FIRST input of the shared form.
  if (isCopy || isCreate) {
    const nameInput = handle.form.querySelector('input') as HTMLInputElement | null;
    if (nameInput) {
      nameInput.focus();
      try { nameInput.select(); } catch { /* ignore */ }
    }
  }

  // Close when clicking anywhere outside the dialog. The listener is stored in
  // editDialogOutsideClick so closeEditDialog() can always detach it -- which
  // matters now that the Copy button of this dialog replaces it from within.
  setTimeout(() => {
    // The dialog may already be gone (e.g. replaced by the Copy dialog).
    if (editDialog !== dialog) return;
    const onDocClick = (ev: MouseEvent): void => {
      if (!dialog.contains(ev.target as Node)) {
        closeEditDialog();
      }
    };
    editDialogOutsideClick = onDocClick;
    document.addEventListener('click', onDocClick);
  }, 0);
}

/** Open the dialog in EDIT mode for an existing model (see openModelDialog). */
function openEditDialog(modelName: string, anchor?: HTMLElement): void {
  openModelDialog('edit', modelName, anchor);
}

/**
 * Open the dialog in COPY mode: everything is copied from an existing model
 * except the NAME, which starts EMPTY. Confirming adds a NEW model to the LLM
 * config (window.axle.addModel) and switches to it.
 */
function openCopyDialog(modelName: string, anchor?: HTMLElement): void {
  openModelDialog('copy', modelName, anchor);
}

/**
 * Open the dialog in CREATE mode: the SAME 'Edit LLM Configuration' form, but
 * completely EMPTY so a brand-new model is described from scratch, and WITHOUT
 * the Copy button (there is nothing to copy when starting a new entry).
 *
 * There is no source model, hence the empty model name. Confirming adds the
 * model through window.axle.addModel and switches to it, exactly like copy
 * mode does.
 */
function openCreateDialog(anchor?: HTMLElement): void {
  openModelDialog('create', '', anchor);
}

// ---- Tab rendering ----
function renderTabs(): void {
  tabBar.innerHTML = '';

  // App icon pinned to the LEFT-MOST end of the model tab bar. The artwork is
  // the inline SVG in src/icons.ts, turned into a data: URL by appIconDataUrl()
  // -- no file is loaded, so the icon needs no path resolution and renders the
  // same from source (npm start), from a packaged asar and from an npm install.
  // The bar is cleared just above, so prepending here keeps the icon the FIRST
  // child on every rebuild: it can never be duplicated and never drifts behind
  // the tabs as they are re-rendered.
  const appIcon = document.createElement('img');
  appIcon.className = 'tabbar-app-icon';
  appIcon.src = appIconDataUrl();
  appIcon.alt = '';
  appIcon.setAttribute('aria-hidden', 'true');
  appIcon.width = 18;
  appIcon.height = 18;
  appIcon.draggable = false;
  // Hovering the icon names the app, exactly as the tabs and the add button do
  // with their own `title` ('Edit this LLM configuration', 'Close tab', 'Add or
  // reopen an LLM'). A native title only fires when the element ACCEPTS THE
  // POINTER, which is why the .tabbar-app-icon rule in src/styles.css no longer
  // sets `pointer-events: none`: with it the hover fell through to the tab
  // bar's drag region and no tooltip ever appeared.
  appIcon.title = 'Open Axle';
  tabBar.prepend(appIcon);

  // Settings icon button pinned IMMEDIATELY to the right of the app icon. It
  // opens the Skill Configuration dialog (src/skillConfig.ts), where the
  // access_db / curl / ssh / scp skill configs are added, edited and removed.
  // Sized the same as the app icon (see .tabbar-settings in styles.css) and
  // inserted right after it so the two read as one unit at the strip's left
  // end on every rebuild.
  const settingsBtn = document.createElement('button');
  settingsBtn.className = 'tabbar-settings';
  settingsBtn.type = 'button';
  settingsBtn.innerHTML = ICON_SETTINGS;
  settingsBtn.title = 'Skill settings';
  settingsBtn.setAttribute('aria-label', 'Skill settings');
  settingsBtn.addEventListener('click', () => {
    void openSkillConfigDialog();
  });
  tabBar.insertBefore(settingsBtn, appIcon.nextSibling);

  for (const model of models) {
    const isActive = model.name === currentModelName;
    const tab = document.createElement('div');
    tab.className = 'tab-button' + (isActive ? ' active' : '');
    tab.dataset.model = model.name;

    // Edit (✎): opens the floating edit dialog for THIS model. The dialog uses
    // the same form as the 'New LLM' page, with the name locked. It is placed
    // BEFORE the label so the tab reads: [✎] [name] [×].
    const edit = document.createElement('span');
    edit.className = 'tab-edit';
    edit.textContent = '\u270E';
    edit.title = 'Edit this LLM configuration';
    edit.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      openEditDialog(model.name, tab);
    });
    tab.appendChild(edit);

    const label = document.createElement('span');
    label.className = 'tab-label';
    label.textContent = model.name;
    label.addEventListener('click', () => switchToModel(model.name));
    tab.appendChild(label);

    const close = document.createElement('span');
    close.className = 'tab-close';
    close.textContent = '\u00d7';
    close.title = 'Close tab';
    close.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      closeModel(model.name);
    });
    tab.appendChild(close);

    tabBar.appendChild(tab);
  }

  // '+' Add tab: offers the closed models to reopen (plus per-model Copy) and
  // the 'New LLM' action, which opens the shared configuration DIALOG in create
  // mode -- an empty form with no Copy button -- instead of a whole tab page.
  const addBtn = document.createElement('button');
  addBtn.className = 'tab-button add-tab';
  addBtn.id = 'add-tab-btn';
  // The '+' glyph is an inline SVG (the SAME createPlusIcon the '+ New LLM'
  // menu entry uses) rather than a text character: it stays crisp at any size,
  // inherits the button colour through currentColor, and is centred by the
  // .tab-button.add-tab rules in styles.css.
  addBtn.appendChild(createPlusIcon());
  addBtn.title = 'Add or reopen an LLM';
  addBtn.setAttribute('aria-label', 'Add or reopen an LLM');
  addBtn.addEventListener('click', openAddMenu);
  tabBar.appendChild(addBtn);

}

function showWorkspaces(): void {
  tabBar.classList.remove('hidden');
  workspaces.classList.remove('hidden');
  // Ensure the right-side dock is initialized (idempotent) as soon as the
  // workspaces shell is shown, so its tabs and resize grip are ready to use.
  initRightWorkspace();
}

/** Show only the active model's workspace panel; hide the rest (and config). */
function switchToModel(modelName: string): void {
  // Any open edit popover belongs to the tab being left behind.
  closeEditDialog();

  currentModelName = modelName;
  // Let the attachment module know which tab is in focus so getPastedImages() /
  // window.pastedImages default to THIS model's pending images.
  setActiveModelName(modelName);
  window.axle.switchAgent(modelName);

  // Point the right-dock 'Files' tab at this model so it shows the working
  // directory of the model currently in focus.
  setFilesModelName(modelName);
  // Keep the Sessions tab on the same model as the Files tab.
  setSessionsModelName(modelName);

  // The view space is model based too, like the 'Files' tab: switching models
  // destroys the view space of the model being left behind and leaves this
  // model's view space collapsed, so no file of another model stays visible.
  setViewSpaceModelName(modelName);

  // Toggle visibility so only the active model's panel is shown.
  for (const [name, ws] of workspaceMap) {
    ws.panel.classList.toggle('hidden', name !== modelName);
  }

  // Update tab active state.
  const tabs = tabBar.querySelectorAll('.tab-button');
  tabs.forEach((tab) => {
    const el = tab as HTMLElement;
    el.classList.toggle('active', el.dataset.model === modelName);
  });

}



/** Close a model tab: deactivate it, remove its workspace, switch elsewhere. */
async function closeModel(name: string): Promise<void> {
  // An open edit popover belongs to the tab being removed.
  closeEditDialog();

  try {
    await window.axle.setModelActive(name, false);
  } catch (e) {
    console.error('Failed to close model:', e);
  }

  models = models.filter(m => m.name !== name);

  const ws = workspaceMap.get(name);
  if (ws) {
    ws.panel.remove();
    workspaceMap.delete(name);
    // Forget this model's pending pasted images together with its panel so
    // no state outlives the destroyed attachment button/popover (this also
    // revokes any pending object URLs).
    disposeAttachment(name);
    disposePrevRespId(name);
  }

  if (currentModelName === name) {
    currentModelName = null;
  }

  renderTabs();

  if (models.length > 0) {
    switchToModel(models[0].name);
  } else {
    // No model left: there is no config TAB page any more, so simply show the
    // (empty) workspaces shell and offer the create dialog.
    showWorkspaces();
    openCreateDialog();
  }
}

/** Reopen a previously-closed model: reactivate it and switch to it. */
async function reopenModel(name: string): Promise<void> {
  try {
    await window.axle.setModelActive(name, true);
    models = await window.axle.getActiveModels();
    allModels = await window.axle.getModels();
  } catch (e) {
    console.error('Failed to reopen model:', e);
    return;
  }
  buildAllWorkspaces();
  renderTabs();
  switchToModel(name);
}

// ---- '+ Add' menu icons ----

/** SVG namespace used by every inline menu icon. */
/**
 * Last caret position per chat text box, keyed by the textarea itself.
 *
 * A BLURRED textarea reports selectionStart/selectionEnd as 0/0, which cannot be
 * told apart from a caret at the very start of the text. Clicking a Files-tab
 * row blurs the chat box, so the row's copy button can never read the live
 * selection; the position is therefore remembered while the box still has focus
 * (see the listeners in buildWorkspace) and reused when the path is inserted.
 */
const chatCaretPositions = new WeakMap<HTMLTextAreaElement, number>();

/** Record the caret position of `el`, so it survives the box losing focus. */
function rememberChatCaret(el: HTMLTextAreaElement): void {
  const pos = el.selectionStart;
  if (typeof pos === 'number') {
    chatCaretPositions.set(el, pos);
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** One drawing primitive of an inline icon. */
interface MenuIconPart {
  tag: 'path' | 'rect';
  attrs: Record<string, string>;
}

/**
 * Build one inline SVG icon for the '+ Add' menu.
 *
 * The elements are created with createElementNS (never innerHTML), so the
 * renderer cannot accidentally inject markup, and the drawing strokes with
 * `currentColor`: the icon then follows the surrounding button's colour and
 * its hover state without any extra CSS rule per state.
 */
function createMenuIcon(parts: MenuIconPart[]): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg') as SVGSVGElement;
  svg.setAttribute('class', 'menu-icon');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');

  for (const part of parts) {
    const el = document.createElementNS(SVG_NS, part.tag);
    for (const [name, value] of Object.entries(part.attrs)) {
      el.setAttribute(name, value);
    }
    svg.appendChild(el);
  }

  return svg;
}

/**
 * 'Copy' icon: two overlapping sheets, drawn in the same outline style as the
 * rest of the UI. Used by the per-model Copy button of the '+ Add' menu.
 */
function createCopyIcon(): SVGSVGElement {
  return createMenuIcon([
    { tag: 'rect', attrs: { x: '8', y: '8', width: '14', height: '14', rx: '2', ry: '2' } },
    { tag: 'path', attrs: { d: 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2' } },
  ]);
}

/**
 * 'Plus' icon used by the '+ Add' tab and the '+ New LLM' menu entry.
 *
 * The MARKUP lives in src/icons.ts (PLUS_ICON_SVG) because the view space's
 * command-line add button draws the very same glyph - one definition, so the
 * two tab strips cannot drift apart. This wrapper only turns that string into
 * an element for the two call sites that append one.
 */
function createPlusIcon(): SVGSVGElement {
  const tpl = document.createElement('template');
  tpl.innerHTML = PLUS_ICON_SVG;
  return tpl.content.firstElementChild as SVGSVGElement;
}

/** Remove any add-menu dropdown. */
function closeAddMenu(): void {
  const existing = document.getElementById('add-menu');
  if (existing) {
    existing.remove();
  }
}

/**
 * Click handler for the '+' Add tab. If there are inactive (closed) models,
 * show a small dropdown letting the user reopen one or create a brand new LLM.
 * If there are none, open the new-LLM dialog directly.
 */
async function openAddMenu(): Promise<void> {
  // Refresh the full list so the menu reflects the latest closed models.
  try {
    allModels = await window.axle.getModels();
  } catch (e) {
    console.error('Failed to load all models:', e);
  }

  const inactive = allModels.filter(m => !models.some(a => a.name === m.name));

  // With no closed model to offer, the '+' button goes straight to creating a
  // new LLM: the SAME 'Edit LLM Configuration' dialog, empty and anchored to
  // this very button.
  if (inactive.length === 0) {
    openCreateDialog(document.getElementById('add-tab-btn') ?? undefined);
    return;
  }

  // Toggle: if a menu is already open, close it.
  if (document.getElementById('add-menu')) {
    closeAddMenu();
    return;
  }

  const menu = document.createElement('div');
  menu.id = 'add-menu';
  menu.className = 'add-menu';

  for (const m of inactive) {
    // One ROW per closed model: the model name (reopen) fills the row and the
    // icon-only 'Copy' button is pinned to its RIGHT EDGE -- the same column
    // every other icon of this menu occupies (see .add-menu-copy and
    // .add-menu-icon-cell in styles.css). Copying opens the SAME dialog as the
    // edit (✎) icon -- every value is pre-filled from this model except the
    // name -- and confirming adds a NEW model to the LLM config.
    const row = document.createElement('div');
    row.className = 'add-menu-row';

    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'add-menu-item add-menu-name';
    item.textContent = m.name;
    item.title = 'Reopen ' + m.name;
    item.addEventListener('click', () => {
      closeAddMenu();
      reopenModel(m.name);
    });
    row.appendChild(item);

    // Icon-only Copy button: the label lives in the tooltip / aria-label, the
    // drawing in the inline SVG icon (createCopyIcon, currentColor stroked).
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'add-menu-item add-menu-copy';
    copyBtn.title = 'Copy ' + m.name + ' to a new LLM';
    copyBtn.setAttribute('aria-label', 'Copy ' + m.name + ' to a new LLM');
    copyBtn.appendChild(createCopyIcon());
    copyBtn.addEventListener('click', (ev: MouseEvent) => {
      ev.stopPropagation();
      // The dialog is anchored to the '+ Add' tab button, exactly like the
      // edit popover is anchored to its tab.
      const anchor = document.getElementById('add-tab-btn') ?? undefined;
      closeAddMenu();
      openCopyDialog(m.name, anchor);
    });
    row.appendChild(copyBtn);

    menu.appendChild(row);
  }

  // Divider between the reopen list and the 'create new' action.
  const divider = document.createElement('div');
  divider.className = 'add-menu-divider';
  menu.appendChild(divider);

  // '+ New LLM': the label fills the row and the plus icon sits in the SAME
  // right-hand column as the per-model Copy icons (a single flex button keeps
  // the whole row clickable while its icon stays aligned).
  const newItem = document.createElement('button');
  newItem.type = 'button';
  newItem.className = 'add-menu-item add-menu-new';

  const newLabel = document.createElement('span');
  newLabel.className = 'add-menu-label';
  newLabel.textContent = 'New LLM';
  newItem.appendChild(newLabel);

  const newIconCell = document.createElement('span');
  newIconCell.className = 'add-menu-icon-cell';
  newIconCell.appendChild(createPlusIcon());
  newItem.appendChild(newIconCell);

  newItem.addEventListener('click', () => {
    // The create dialog is anchored to the '+ Add' button, exactly like the
    // per-model Copy entries above, so it appears where the menu was.
    const anchor = document.getElementById('add-tab-btn') ?? undefined;
    closeAddMenu();
    openCreateDialog(anchor);
  });
  menu.appendChild(newItem);

  // Attach to <body> and float it (position: fixed) directly under the '+ Add'
  // button using viewport coordinates, so the tab bar's overflow can't clip it.
  document.body.appendChild(menu);
  const addBtnEl = document.getElementById('add-tab-btn');
  if (addBtnEl) {
    const r = addBtnEl.getBoundingClientRect();
    menu.style.left = r.left + 'px';
    menu.style.top = (r.bottom + 2) + 'px';
  }

  // Close the menu when clicking anywhere else.
  setTimeout(() => {
    const onDocClick = (ev: MouseEvent) => {
      if (!menu.contains(ev.target as Node)) {
        closeAddMenu();
        document.removeEventListener('click', onDocClick);
      }
    };
    document.addEventListener('click', onDocClick);
  }, 0);
}

// ---- Right-side dock (pluggable workspace tabs) ----

/**
 * Register the built-in right-dock tab types and open them. The dock is
 * PLUGGABLE: additional tab types can be added later by calling
 * registerRightTab() (or via window.rightWorkspace.registerTab). The first two
 * built-in tabs are:
 *   - 'Logs'  -> the live application log (src/logView.ts)
 *   - 'Files' -> the working directory's sub-folders and files (src/filesTab.ts)
 */
/**
 * Open the folder chooser and apply the chosen directory to the ACTIVE model,
 * then refresh the Files tab so its listing reflects the new directory. This
 * is the handler invoked by the Files tab's '...' (Change Dir) button; it is
 * registered via setFilesChangeDirHandler in setupRightWorkspace().
 */
async function changeActiveDir(): Promise<void> {
  const modelName = currentModelName;
  if (!modelName) {
    console.warn('Change Dir: no active model.');
    return;
  }

  const chosenDir = await openFolderChooser(modelName);
  console.log(`Selecting ${chosenDir}`);
  if (!chosenDir) return;

  await window.axle.setWorkingDir(chosenDir, modelName);
  await window.axle.cd(chosenDir, modelName);

  // Reflect the new directory in the ACTIVE model's workspace dir label.
  const ws = workspaceMap.get(modelName);
  if (ws) ws.dirLabel.textContent = chosenDir;

  // END THIS MODEL'S TERMINALS BEFORE the area is closed. A terminal is bound
  // to the directory it was started in: its prompt, its cwd and - for an
  // ssh:// directory - the host it is connected to all describe a tree that is
  // no longer current. Closing the area deliberately leaves terminals running,
  // so the directory change has to destroy them itself; otherwise a build would
  // keep writing to the OLD directory under a prompt labelled with the new one.
  destroyCmdTabs(modelName);

  // Close the view space BEFORE anything can look at it again. Every file it
  // shows was opened from the OLD tree, and the searchable path box derives its
  // search base from this model's working directory - so a surviving tab went on
  // searching a directory that is no longer current (a remote search then failed
  // outright, because the old ssh:// base no longer resolved). Closing the area
  // means the next reveal mounts fresh from the directory set just above.
  closeViewSpace();

  // Reload the Files tab so the listing reflects the new working directory.
  refreshFiles();
}

/**
 * Verify a user-typed directory and, only when valid, apply it to the ACTIVE
 * model (setWorkingDir + cd), update that model's workspace dir label and
 * refresh the Files tab. Returns true on success, false when the path is
 * invalid / no model is active, so the Files tab's editable path box can revert
 * the typed value. Registered via setFilesSetDirHandler in setupRightWorkspace().
 */
async function applyTypedDir(path: string): Promise<boolean> {
  const modelName = currentModelName;
  if (!modelName) {
    console.warn('Change Dir: no active model.');
    return false;
  }

  const dir = path.trim();
  if (!dir) return false;

  // 1) Verify the typed path BEFORE changing anything.
  let valid = false;
  try {
    valid = await window.axle.validateDir(dir);
  } catch (e) {
    console.error('validateDir failed:', e);
    valid = false;
  }
  if (!valid) {
    console.warn('Change Dir: invalid directory:', dir);
    return false;
  }

  // 2) Apply the verified path to the active model.
  await window.axle.setWorkingDir(dir, modelName);
  await window.axle.cd(dir, modelName);

  // Reflect the new directory in the ACTIVE model's workspace dir label.
  const ws = workspaceMap.get(modelName);
  if (ws) ws.dirLabel.textContent = dir;

  // END THIS MODEL'S TERMINALS BEFORE the area is closed. A terminal is bound
  // to the directory it was started in: its prompt, its cwd and - for an
  // ssh:// directory - the host it is connected to all describe a tree that is
  // no longer current. Closing the area deliberately leaves terminals running,
  // so the directory change has to destroy them itself; otherwise a build would
  // keep writing to the OLD directory under a prompt labelled with the new one.
  destroyCmdTabs(modelName);

  // Close the view space BEFORE anything can look at it again. Every file it
  // shows was opened from the OLD tree, and the searchable path box derives its
  // search base from this model's working directory - so a surviving tab went on
  // searching a directory that is no longer current (a remote search then failed
  // outright, because the old ssh:// base no longer resolved). Closing the area
  // means the next reveal mounts fresh from the directory set just above.
  closeViewSpace();

  // Reload the Files tab so the listing reflects the new working directory.
  refreshFiles();

  return true;
}

/**
 * Install the ONE application-wide Ctrl+P handler.
 *
 * Ctrl+P means 'find a file' everywhere in this application, and WHICH control
 * performs the search depends on what is on screen:
 *
 *   1. the VIEW SPACE is expanded   -> the path box in its header
 *   2. the FILES TAB is expanded    -> the path box in that tab's path row
 *   3. neither is expanded          -> a search popup over the main screen
 *
 * The listener is installed ONCE and uses the CAPTURE phase, so Monaco (whose
 * own key handling listens on its textarea) can never consume the shortcut
 * first, and so the three cases are decided in exactly one place instead of
 * each surface competing for the same key.
 *
 * A match picked in case 3 opens the Files tab (revealing the right dock when
 * it is collapsed), highlights the entry, and opens the view space to edit it -
 * the same result as picking the file in the Files tab itself.
 */
function installGlobalCtrlP(): void {
  document.addEventListener('keydown', (ev: KeyboardEvent) => {
    // Ctrl+P only - not Ctrl+Shift+P / Ctrl+Alt+P, which editors use for other
    // commands. Meta is accepted so the gesture also works on macOS.
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey || ev.shiftKey) return;
    if (ev.key !== 'p' && ev.key !== 'P') return;

    // The quick search popup owns the shortcut while it is open: a second
    // Ctrl+P must not wipe the query the user is typing.
    if (isQuickSearchOpen()) return;

    // 1) The view space has the searchable path box in its header.
    if (enterViewSpaceSearch()) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    // 2) The Files tab has the same box in its path row - but only when that
    //    tab is the one really on screen (visible dock, active tab).
    if (isRightTabVisible(FILES_TAB_ID) && enterFilesTabSearch()) {
      ev.preventDefault();
      ev.stopPropagation();
      return;
    }

    // 3) Neither is expanded: pop the search box up over the main screen.
    ev.preventDefault();
    ev.stopPropagation();
    openQuickSearch((filePath: string) => {
      // The SAME order as doing it by hand: bring the Files tab up first (a
      // collapsed dock must expand too - openRightTab alone early-returns when
      // the Files tab is already the active one, which left the dock collapsed
      // and the highlight invisible), then let the shared opener highlight the
      // entry in that listing and open the view space on the file.
      openRightTab(FILES_TAB_ID);
      expandRightWorkspace();
      void openFileAtPath(filePath);
    });
  }, true);
}

function setupRightWorkspace(): void {
  // Register the change-dir handler invoked by the Files tab's '...' button.
  // It operates on the model currently in focus (currentModelName).
  setFilesChangeDirHandler(() => { void changeActiveDir(); });

  // A file picked out of a SEARCH RESULT must highlight its row in the Files
  // tab, no matter WHICH path box did the picking: the quick search popup
  // already does it (openFileAtPath), and the path boxes in the view space, the
  // code editor and the image preview all end up in the one shared opener
  // (openSearchResult in src/viewSpace.ts). That module cannot import the Files
  // tab (src/filesTab.ts already imports it), so the highlighter is injected
  // here, where both sides are visible. Without this the highlight only landed
  // on the FIRST match - the one opened before the view space had a path box to
  // search from - and every later pick opened the file with nothing selected.
  setViewSpaceSearchResultHighlight((filePath: string) => {
    void highlightFile(filePath);
  });

  // Register the typed-path handler invoked by the Files tab's editable path
  // box; it verifies the typed directory and applies it to the active model.
  setFilesSetDirHandler((p: string) => applyTypedDir(p));

  // Register BOTH halves of the Files tab's command-line TOGGLE: the button
  // opens the view space in command-line mode, and a second click puts it away
  // again. The view space owns the command line, so the Files tab only forwards
  // the requests.
  setFilesCmdOpenHandler(() => openCmdViewSpace());
  setFilesCmdCloseHandler(() => closeCmdView());
  // Keep the button's glyph in step with the real state, including when the
  // command line is closed somewhere else (the view-space header x, its mode
  // toggle, a working-directory change, or the last terminal tab closing).
  onCmdViewStateChange((open) => setFilesCmdLineOpen(open));

  // Tell the view space where its command line should start. The working
  // directory is per model and is displayed in that model's workspace header,
  // so it is read from there on EVERY open - a cd picked up after startup is
  // then what the next command session runs in, instead of the directory that
  // happened to be current when this module loaded.
  setViewSpaceWorkingDirProvider(() => {
    const ws = currentModelName ? workspaceMap.get(currentModelName) : undefined;
    return ws && ws.dirLabel ? ws.dirLabel.textContent || undefined : undefined;
  });

  // Register the 'insert into chat' handler invoked by a highlighted Files-tab
  // row's copy button: insert the entry's path into the chat box of the model
  // currently in focus AT THE CARET (not appended at the end), then focus the
  // box and leave the caret right after the inserted text so typing continues
  // seamlessly. A separating space is added on either side only when the text
  // around the caret does not already provide one. No-op when no model is
  // active.
  setFilesInsertToChatHandler((fileName: string) => {
    if (!fileName) {
      return;
    }
    const modelName = currentModelName;
    if (!modelName) {
      return;
    }
    const ws = workspaceMap.get(modelName);
    if (!ws) {
      return;
    }

    const input = ws.messageInput;
    const value = input.value;
    // Where the path lands. While the box HAS focus the live selection is the
    // truth; but it loses focus BEFORE this handler runs (clicking a Files row
    // blurs it) and a BLURRED textarea reports 0/0, which cannot be told apart
    // from a caret at the very start. Reading 0/0 as 'no caret' and falling
    // back to the end is what made the path always land at the end. The last
    // real position is therefore remembered while the box still had focus
    // (rememberChatCaret, wired to the textarea's own events in buildWorkspace)
    // and reused here; only a box that never held a caret uses the end.
    let start: number;
    let end: number;
    if (document.activeElement === input) {
      start = input.selectionStart ?? value.length;
      end = input.selectionEnd ?? value.length;
    } else {
      const remembered = chatCaretPositions.get(input);
      start = typeof remembered === 'number' ? remembered : value.length;
      end = start;
    }
    // Clamp against a value that changed while the box was unfocused, so a
    // remembered position can never point past the text.
    if (start > value.length) {
      start = value.length;
    }
    if (end > value.length) {
      end = value.length;
    }
    if (end < start) {
      end = start;
    }

    const before = value.slice(0, start);
    const after = value.slice(end);
    const lead = before && !/\s$/.test(before) ? ' ' : '';
    const trail = after && !/^\s/.test(after) ? ' ' : '';
    const insertion = lead + fileName + trail;

    input.value = before + insertion + after;

    // Focus the chat box and place the caret right after the inserted path, so
    // the next keystroke continues the sentence instead of jumping elsewhere.
    input.focus();
    const caret = start + insertion.length;
    try {
      input.setSelectionRange(caret, caret);
    } catch {
      /* setSelectionRange is unsupported for some input types; ignore. */
    }
    // Keep the stored position in step with the caret just placed: the next copy
    // then inserts right after THIS path instead of reusing the stale pre-insert
    // position.
    rememberChatCaret(input);
    // A programmatic .value write fires no 'input' event, so anything listening
    // for it (the auto-growing textarea) would keep the old height. Dispatch it
    // so the box relayouts exactly as it does while typing.
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // Register the built-in tab TYPES (idempotent: re-registering just replaces
  // the definition, so it is safe to call on every init).
  registerRightTab({
    id: LOGS_TAB_ID,
    title: 'Logs',
    icon: '\ud83d\udcdc',
    order: 10,
    mount: buildLogView,
  });
  registerRightTab({
    id: SESSIONS_TAB_ID,
    title: 'Sessions',
    icon: '\ud83d\udd52',
    order: 15,
    mount: buildSessionsView,
  });
  registerRightTab({
    id: FILES_TAB_ID,
    title: 'Files',
    icon: '\ud83d\udcc1',
    order: 20,
    mount: buildFilesView,
  });

  // Initialize the dock controller (resolves its DOM elements and wires the
  // resize grip) -- idempotent, so calling it again in showWorkspaces is safe.
  initRightWorkspace();

  // Open all three built-in tabs so they are ready in the dock. (openRightTab
  // expands the dock via setActive -> showDock; we collapse it right after so
  // the app starts minimized.)
  openRightTab(LOGS_TAB_ID);
  openRightTab(SESSIONS_TAB_ID);
  openRightTab(FILES_TAB_ID);

  // Start with the dock COLLAPSED (minimized) at the far right: only the
  // extend button is shown until the user clicks it to expand.
  collapseRightWorkspace();
}

// ---- Initialization ----
async function init(): Promise<void> {
  window.axle.onBroadcast((data: AxleBroadcast) => handleResponse(data));

  // Bring up the pluggable right-side dock (Logs, Sessions and Files tabs).
  setupRightWorkspace();

  // One application-wide Ctrl+P: view space / Files tab / quick search popup,
  // decided by what is on screen.
  installGlobalCtrlP();

  // Keep the right workspace at its current SHOW PERCENTAGE when the main
  // window is resized: recompute --right-width from the retained fraction.
  // Debounced via requestAnimationFrame so a burst of resize events only
  // triggers one re-layout per frame.
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => {
      resizeRaf = 0;
      handleRightWorkspaceResize();
    });
  });

  // Publish the height of the app's TOP HEADER BAND (the model tab bar on the
  // left and the dock header on the right) as --app-header-height on :root.
  //
  // A maximized dialog (file editor, image viewer, HTML preview) is appended to
  // document.body inside a fixed overlay. The native window controls
  // (min/max/close) are painted ABOVE the renderer inside that band, so a
  // dialog that stretched to the top of the viewport would cover #tab-bar and
  // .right-dock-header - and the OS window buttons would sit on top of the
  // dialog's own close/max buttons. The `.maximized` rules start every dialog
  // BELOW this band, so measuring it once from the rendered rects (display:none
  // counts as 0) and re-measuring on resize and on either strip changing size
  // (tabs populated, platform class applied) keeps that offset exact.
  const syncAppHeaderHeight = (): void => {
    const strips = [
      document.getElementById('tab-bar'),
      document.querySelector('.right-dock-header') as HTMLElement | null
    ];
    let bottom = 0;
    for (const el of strips) {
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > bottom) {
        bottom = rect.bottom;
      }
    }
    document.documentElement.style.setProperty('--app-header-height', Math.round(bottom) + 'px');
  };
  syncAppHeaderHeight();
  window.addEventListener('resize', syncAppHeaderHeight);
  if (typeof ResizeObserver !== 'undefined') {
    const headerObserver = new ResizeObserver(() => syncAppHeaderHeight());
    const modelBar = document.getElementById('tab-bar');
    const dockBar = document.querySelector('.right-dock-header');
    if (modelBar) headerObserver.observe(modelBar);
    if (dockBar) headerObserver.observe(dockBar);
  }

  // Fetch ACTIVE models (for tabs) and ALL models (for the reopen menu).
  try {
    models = await window.axle.getActiveModels();
  } catch (e) {
    console.error('error retrieving active models:', e);
    models = [];
  }
  try {
    allModels = await window.axle.getModels();
  } catch (e) {
    console.error('error retrieving all models:', e);
    allModels = [];
  }

  if (models.length === 0) {
    // No models configured: show the (empty) workspaces shell -- there is no
    // config TAB page any more -- and open the shared create dialog so the
    // first model can be added straight away.
    showWorkspaces();
    renderTabs();
    openCreateDialog(
      (document.getElementById('add-tab-btn') as HTMLElement | null) ?? undefined
    );
  } else {
    // Build one isolated workspace per model, then activate the first one.
    buildAllWorkspaces();
    showWorkspaces();
    renderTabs();
    switchToModel(models[0].name);
    // Focus the initial model's chat box so the user can type straight away
    // on startup without having to click into it first. requestAnimationFrame
    // defers it until after the panel has been laid out, which is more
    // reliable than focusing an element that was just created.
    const initialWs = workspaceMap.get(models[0].name);
    if (initialWs) {
      requestAnimationFrame(() => {
        initialWs.messageInput.focus();
      });
    }
  }
}

init();
