/**
 * Token-usage odometer for a chat box.
 *
 * Builds ONE square icon button (an odometer) that sits in the top icon tool row
 * and, while the mouse is over it, floats a popup showing the token usage in
 * three tabs plus the running total of the model:
 *
 *   - Last turn          the most recent chat turn
 *   - Last conversation  the conversation the agent is currently extending
 *   - Session total      every turn of the current session
 *   - (footer)           everything used since the model became active
 *
 * The figures are NOT tracked here: each time the popup opens the renderer asks
 * the main process for a fresh snapshot (`window.axle.getTokenUsage`), which is
 * built from the live agent, so the view can never drift from what was billed.
 */
import './tokenUsage.css';
import { ODOMETER_SVG } from './icons';
import type { TokenUsage, TokenUsageSnapshot } from './common/token';

/** Identifiers of the three tabs the popup shows. */
type UsageTab = 'lastTurn' | 'lastConversation' | 'sessionTotal';

/** Tab order and captions, so markup and switching stay in one place. */
const TABS: Array<{ id: UsageTab; label: string }> = [
  { id: 'lastTurn', label: 'Last turn' },
  { id: 'lastConversation', label: 'Last conversation' },
  { id: 'sessionTotal', label: 'Session total' },
];

/** Delay before the popup hides when the mouse leaves (ms), so the pointer can
 * travel from the button onto the popup without it closing in between. */
const HIDE_DELAY = 140;

/** The DOM built for one chat box. */
export interface TokenUsageControl {
  /** The odometer icon button, to append to the icon tool row. */
  button: HTMLButtonElement;
  /** The hover popup, to append to the chat box's `.input-area`. */
  popup: HTMLElement;
}

/** Format a token count for display (thousands separators, safe on NaN). */
function formatCount(value: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '0';
  }
  return Math.round(value).toLocaleString();
}

/** One `label / value` row of the usage table. */
function metricRow(label: string, value: string): HTMLElement {
  const row = document.createElement('div');
  row.className = 'odometer-row';
  const name = document.createElement('span');
  name.className = 'odometer-row-label';
  name.textContent = label;
  const amount = document.createElement('span');
  amount.className = 'odometer-row-value';
  amount.textContent = value;
  row.appendChild(name);
  row.appendChild(amount);
  return row;
}

/**
 * Build the table for ONE usage figure.
 *
 * The cache split is only rendered when the API actually reported cached
 * tokens: a model without prompt caching reports all zeros there, and showing
 * 'cached 0 (0%)' would just be noise. Reasoning tokens follow the same rule.
 */
function buildUsageTable(usage: TokenUsage): HTMLElement {
  const table = document.createElement('div');
  table.className = 'odometer-table';

  table.appendChild(metricRow('Input (prompt)', formatCount(usage.promptTokens)));
  if (usage.cachedPromptTokens > 0 || usage.cacheHitPercent > 0) {
    table.appendChild(
      metricRow(
        'Cached input',
        `${formatCount(usage.cachedPromptTokens)} (${usage.cacheHitPercent}%)`
      )
    );
    table.appendChild(metricRow('Uncached input', formatCount(usage.uncachedPromptTokens)));
  }
  table.appendChild(metricRow('Output (completion)', formatCount(usage.completionTokens)));
  if (usage.reasoningTokens > 0) {
    table.appendChild(metricRow('of which reasoning', formatCount(usage.reasoningTokens)));
  }
  const totalRow = metricRow('Total', formatCount(usage.totalTokens));
  totalRow.classList.add('odometer-row-total');
  table.appendChild(totalRow);
  return table;
}

/**
 * Build the odometer button and its hover popup for ONE chat box.
 *
 * `modelName` selects the agent the snapshot is read from. The popup is NOT
 * positioned here: the caller appends it to `.input-area` and this module
 * anchors it over the button each time it opens.
 */
export function createTokenUsageControl(modelName: string): TokenUsageControl {
  const button = document.createElement('button');
  button.type = 'button';
  // Deliberately NOT `.tool-btn`: that class opts a button into the tool row's
  // click-to-auto-collapse delegation, and this control has to stay put while
  // the popup is being read.
  button.className = 'odometer-btn';
  button.title = 'Token usage';
  button.setAttribute('aria-label', 'Token usage');
  button.innerHTML = ODOMETER_SVG;

  const popup = document.createElement('div');
  popup.className = 'odometer-popup hidden';

  const header = document.createElement('div');
  header.className = 'odometer-header';
  header.textContent = 'Token usage';
  popup.appendChild(header);

  const tabBar = document.createElement('div');
  tabBar.className = 'odometer-tabs';
  popup.appendChild(tabBar);

  const body = document.createElement('div');
  body.className = 'odometer-body';
  popup.appendChild(body);

  const footer = document.createElement('div');
  footer.className = 'odometer-footer';
  popup.appendChild(footer);

  const tabButtons = new Map<UsageTab, HTMLButtonElement>();
  for (const tab of TABS) {
    const tabBtn = document.createElement('button');
    tabBtn.type = 'button';
    tabBtn.className = 'odometer-tab';
    tabBtn.dataset.tab = tab.id;
    tabBtn.textContent = tab.label;
    tabBar.appendChild(tabBtn);
    tabButtons.set(tab.id, tabBtn);
  }

  // The snapshot currently displayed, or null before the first fetch. A tab
  // click re-renders from it without going back over IPC.
  let snapshot: TokenUsageSnapshot | null = null;
  let activeTab: UsageTab = 'lastTurn';

  /** Render the active tab plus the model-total footer from `snapshot`. */
  const renderSnapshot = (): void => {
    for (const [id, tabBtn] of tabButtons) {
      tabBtn.classList.toggle('active', id === activeTab);
    }

    body.textContent = '';
    if (!snapshot) {
      const loading = document.createElement('div');
      loading.className = 'odometer-loading';
      loading.textContent = 'Loading...';
      body.appendChild(loading);
      footer.textContent = '';
      return;
    }

    const usage =
      activeTab === 'lastTurn'
        ? snapshot.lastTurn
        : activeTab === 'lastConversation'
          ? snapshot.lastConversation
          : snapshot.sessionTotal;
    body.appendChild(buildUsageTable(usage));

    // How many turns a tab sums over, so 'Last conversation' vs 'Session total'
    // is readable at a glance.
    const turns = activeTab === 'sessionTotal' ? snapshot.sessionTurns : snapshot.conversationTurns;
    if (activeTab !== 'lastTurn') {
      const meta = document.createElement('div');
      meta.className = 'odometer-meta';
      meta.textContent = `${turns} turn${turns === 1 ? '' : 's'}`;
      body.appendChild(meta);
    }

    footer.textContent =
      `Model total since active: ${formatCount(snapshot.modelTotal.totalTokens)} ` +
      `(in ${formatCount(snapshot.modelTotal.promptTokens)}, ` +
      `out ${formatCount(snapshot.modelTotal.completionTokens)})`;
  };

  for (const tab of TABS) {
    const tabBtn = tabButtons.get(tab.id);
    if (!tabBtn) {
      continue;
    }
    tabBtn.addEventListener('click', (e: MouseEvent) => {
      e.stopPropagation();
      activeTab = tab.id;
      renderSnapshot();
    });
  }

  /** Anchor the popup above the button, clamped inside the chat box. */
  const positionPopup = (): void => {
    const area = button.offsetParent as HTMLElement | null;
    if (!area) {
      popup.style.left = '0px';
      return;
    }
    const maxLeft = Math.max(0, area.clientWidth - popup.offsetWidth);
    const left = Math.min(Math.max(0, button.offsetLeft), maxLeft);
    popup.style.left = `${left}px`;
  };

  let hideTimer: number | null = null;

  const cancelHide = (): void => {
    if (hideTimer !== null) {
      window.clearTimeout(hideTimer);
      hideTimer = null;
    }
  };

  const hide = (): void => {
    cancelHide();
    popup.classList.add('hidden');
  };

  const scheduleHide = (): void => {
    cancelHide();
    hideTimer = window.setTimeout(() => {
      hideTimer = null;
      popup.classList.add('hidden');
    }, HIDE_DELAY);
  };

  /** Open the popup and refresh the figures from the main process. */
  const show = async (): Promise<void> => {
    cancelHide();
    popup.classList.remove('hidden');
    positionPopup();
    renderSnapshot();
    try {
      snapshot = await window.axle.getTokenUsage(modelName);
    } catch {
      // A failed lookup must not leave a spinner on screen: fall back to zeroed
      // figures so the popup still explains itself.
      snapshot = null;
      body.textContent = '';
      const error = document.createElement('div');
      error.className = 'odometer-loading';
      error.textContent = 'Token usage is unavailable.';
      body.appendChild(error);
      footer.textContent = '';
      return;
    }
    if (!popup.classList.contains('hidden')) {
      renderSnapshot();
    }
  };

  button.addEventListener('mouseenter', () => {
    void show();
  });
  button.addEventListener('mouseleave', scheduleHide);
  popup.addEventListener('mouseenter', cancelHide);
  popup.addEventListener('mouseleave', scheduleHide);

  return { button, popup };
}
