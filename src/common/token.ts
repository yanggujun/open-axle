/**
 * Token-usage accounting shared by the model layer, the agent and the session
 * store. Nothing here depends on the API client or on any other module, so all
 * of them can use the same shape without importing each other.
 */

/**
 * A snapshot of every usage figure the UI shows for ONE model, taken from the
 * live agent. All four figures are plain {@link TokenUsage} values so the view
 * can render them with one helper:
 *
 *   - `lastTurn`          the usage of the latest turn
 *   - `lastConversation`  the turns of the latest conversation of the session
 *   - `sessionTotal`      every turn of the current session
 *   - `modelTotal`        every turn since the model/agent became active
 *
 * The first three are read from the session, which records each turn's usage on
 * its own response; only `modelTotal` is accumulated by the agent, because the
 * session is replaced whenever it is flushed.
 */
export interface TokenUsageSnapshot {
  lastTurn: TokenUsage;
  lastConversation: TokenUsage;
  sessionTotal: TokenUsage;
  modelTotal: TokenUsage;
  /** Id of the session the three session-scoped figures belong to. */
  sessionId: string;
  /** Number of turns the current session recorded. */
  sessionTurns: number;
  /** Number of turns the latest conversation recorded. */
  conversationTurns: number;
}

/**
 * Token usage reported by the API for ONE chat turn. Both APIs are normalized
 * to this same shape: the completion API reports prompt_tokens /
 * completion_tokens, the responses API reports input_tokens / output_tokens.
 */
export interface TokenUsage {
  /** Total input tokens (`prompt_tokens` / `input_tokens`). */
  promptTokens: number;
  /** Total output tokens (`completion_tokens` / `output_tokens`). */
  completionTokens: number;
  /** Total tokens reported by the API (`total_tokens`). */
  totalTokens: number;
  /** Cache-HIT input tokens, i.e. the part served from the prompt cache. */
  cachedPromptTokens: number;
  /** Cache-MISS input tokens, i.e. `promptTokens - cachedPromptTokens`. */
  uncachedPromptTokens: number;
  /** Share of the input served from cache, clamped to 0..100 and rounded. */
  cacheHitPercent: number;
  /** Reasoning tokens (a SUBSET of `completionTokens`, not additional). */
  reasoningTokens: number;
}

/** A zeroed {@link TokenUsage}, used when the API reports no usage. */
export function emptyTokenUsage(): TokenUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedPromptTokens: 0,
    uncachedPromptTokens: 0,
    cacheHitPercent: 0,
    reasoningTokens: 0,
  };
}

/**
 * The cache-hit share of `promptTokens`, clamped to 0..100 and rounded to two
 * decimals. A zero prompt (or a gateway reporting more cached tokens than it
 * sent) yields a sane value instead of NaN or a percentage above 100.
 */
function computeCacheHitPercent(cachedPromptTokens: number, promptTokens: number): number {
  if (promptTokens <= 0) {
    return 0;
  }
  const percent = (cachedPromptTokens / promptTokens) * 100;
  return Math.round(Math.min(100, Math.max(0, percent)) * 100) / 100;
}

/**
 * Build a {@link TokenUsage} from the raw numbers, deriving the cache-miss
 * input and the cache-hit percentage. Missing values are expected to be passed
 * as 0: the fields are simply empty when the model or the API does not report
 * them.
 */
export function buildTokenUsage(
  promptTokens: number,
  completionTokens: number,
  cachedPromptTokens: number,
  reasoningTokens: number,
  totalTokens?: number
): TokenUsage {
  const cached = Math.max(0, Math.min(cachedPromptTokens, promptTokens));
  return {
    promptTokens,
    completionTokens,
    totalTokens:
      typeof totalTokens === 'number' ? totalTokens : promptTokens + completionTokens,
    cachedPromptTokens: cached,
    uncachedPromptTokens: promptTokens - cached,
    cacheHitPercent: computeCacheHitPercent(cached, promptTokens),
    reasoningTokens,
  };
}

/**
 * Add two usages together, field by field.
 *
 * The cache-hit percentage of the sum is RECOMPUTED from the accumulated
 * totals rather than averaged from the two inputs, so a turn with a huge
 * prompt outweighs a turn with a tiny one as it should.
 */
export function addTokenUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  const promptTokens = left.promptTokens + right.promptTokens;
  const cachedPromptTokens = left.cachedPromptTokens + right.cachedPromptTokens;
  return {
    promptTokens,
    completionTokens: left.completionTokens + right.completionTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    cachedPromptTokens,
    uncachedPromptTokens: left.uncachedPromptTokens + right.uncachedPromptTokens,
    cacheHitPercent: computeCacheHitPercent(cachedPromptTokens, promptTokens),
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
  };
}
