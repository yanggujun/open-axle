import OpenAI from 'openai';
import { logger } from './logger';
import { AxlePrompt } from './prompt';
import { Attachment } from '../common/common';
import { TokenUsage, emptyTokenUsage, buildTokenUsage } from '../common/token';

export interface ChatInput {
  userinput: string;
  messageId: string;
  attachments?: Attachment[];
  prevRespId?: string;
}

/** Content of a conversation message: a plain string or a multimodal parts array. */
export type MessageContent = string | any[];

export interface ConversationMessage {
  role: string;
  content: MessageContent;
  id: string;
}

/**
 * Hard limit on the number of image attachments forwarded to the model. Only
 * the first MAX_ATTACHMENTS are kept; the UI enforces the same limit.
 */
export const MAX_ATTACHMENTS = 5;

/**
 * Build a `data:image/<format>;base64,<content>` URL from a base64 attachment.
 */
export function toDataUrl(attachment: Attachment): string {
  const format = attachment.format || 'png';
  return `data:image/${format};base64,${attachment.content}`;
}

/**
 * Keep only the first MAX_ATTACHMENTS non-empty attachments from a list.
 * Returns an empty array when nothing usable is provided.
 */
export function limitAttachments(attachments?: Attachment[]): Attachment[] {
  if (!attachments || attachments.length === 0) {
    return [];
  }
  return attachments.filter((a) => a && a.content).slice(0, MAX_ATTACHMENTS);
}

/**
 * Build the user message content for the completion API, embedding EVERY
 * attachment (capped at MAX_ATTACHMENTS) as an `image_url` part. Falls back to
 * the plain text string when there is no attachment, preserving legacy behavior.
 */
export function buildUserContent(text: string, attachments?: Attachment[]): MessageContent {
  const limited = limitAttachments(attachments);
  if (limited.length === 0) {
    return text;
  }
  return [
    { type: 'text', text },
    ...limited.map((a) => ({ type: 'image_url', image_url: { url: toDataUrl(a) } })),
  ];
}

/**
 * Build the `input` payload for the responses API. When attachments are present
 * this returns a single user message whose content parts contain an `input_text`
 * part and one `input_image` part per attachment (capped at MAX_ATTACHMENTS);
 * otherwise it returns the plain text string, preserving legacy behavior.
 */
export function buildResponsesInput(text: string, attachments?: Attachment[]): any {
  const limited = limitAttachments(attachments);
  if (limited.length === 0) {
    return text;
  }
  return [
    {
      role: 'user',
      content: [
        { type: 'input_text', text },
        ...limited.map((a) => ({ type: 'input_image', image_url: toDataUrl(a) })),
      ],
    },
  ];
}

/**
 * Convert completion-style message content into responses-API input parts.
 *
 * The history a model holds is built for the COMPLETION api, where an
 * attachment is an `image_url` part with a `data:` url and text is a `text`
 * part. The responses API names those `input_image` / `input_text`, so a part
 * is translated here rather than being sent in the wrong shape; a plain string
 * becomes a single text part.
 */
function buildResponsesParts(content: MessageContent): any[] {
  if (typeof content === 'string') {
    return content.length > 0 ? [{ type: 'input_text', text: content }] : [];
  }
  const parts: any[] = [];
  for (const part of content) {
    if (part?.type === 'image_url' && part.image_url?.url) {
      parts.push({ type: 'input_image', image_url: part.image_url.url });
    } else if (typeof part?.text === 'string' && part.text.length > 0) {
      parts.push({ type: 'input_text', text: part.text });
    }
  }
  return parts;
}

/**
 * Build the responses-API `input` from a conversation history plus the new turn.
 *
 * Like the completion API, this API sends the WHOLE conversation recorded so
 * far - earlier turns of this session and, after a session load, the exchanges
 * seeded by AxleAgent.loadSession - replayed as input user/assistant messages
 * ahead of the new one, attachments included. That replay IS the context of the
 * request; no server-side chain is used.
 *
 * The new turn is appended last, built exactly like {@link buildResponsesInput}
 * would build it on its own.
 */
export function buildResponsesHistoryInput(
  history: ConversationMessage[],
  text: string,
  attachments?: Attachment[]
): any[] {
  const items: any[] = [];
  for (const msg of history) {
    const parts = buildResponsesParts(msg.content);
    if (parts.length === 0) {
      continue;
    }
    items.push({ role: msg.role === 'assistant' ? 'assistant' : 'user', content: parts });
  }

  const limited = limitAttachments(attachments);
  if (limited.length === 0) {
    items.push({ role: 'user', content: [{ type: 'input_text', text }] });
  } else {
    items.push({
      role: 'user',
      content: [
        { type: 'input_text', text },
        ...limited.map((a) => ({ type: 'input_image', image_url: toDataUrl(a) })),
      ],
    });
  }
  return items;
}

/**
 * The uniform result of ONE chat turn, shared by BOTH APIs. `text` is the
 * model's textual output; `binary` is a raw base64 image (no `data:` prefix)
 * emitted by the responses API when the model returns an image, and is always
 * null for the completion API (which only ever produces text).
 */
export interface ChatResult {
  text: string;
  binary: string | null;
  respId: string | null;
  /** Tokens consumed by this turn, normalized across both APIs. */
  usage: TokenUsage;
}

/**
 * Strip a leading `data:image/<type>;base64,` prefix from a value, returning
 * raw base64. Values that are already raw base64 are returned unchanged.
 */
export function stripDataUrl(value: string): string {
  if (!value) return value;
  const marker = ';base64,';
  const idx = value.indexOf(marker);
  if (value.startsWith('data:') && idx >= 0) {
    return value.slice(idx + marker.length);
  }
  return value;
}

export class Model {
  apiKey: string;
  baseUrl: string;
  modelName: string;
  prompt: AxlePrompt;
  maxTokens: number;
  responses: boolean;
  previousRespId: string | null = null;
  responsesClient?: OpenAI;
  /**
   * Per-model conversation history, owned by the Model itself. Every turn
   * (the user request as sent plus the assistant reply) is recorded here by
   * {@link recordTurn} and replayed ahead of the new turn on the next request
   * by BOTH APIs: the completion API as the `messages` list and the responses
   * API as the `input` list. The list is also seeded from a stored session
   * (see AxleAgent.loadSession) before being replayed the same way, and it is
   * reset by {@link clear}.
   */
  conversationHistory: ConversationMessage[] = [];

  /**
   * Responses API only: the ORDERED list of the responses this session
   * created, keyed by the id of the user message that produced them.
   *
   * A Map keeps insertion order for string keys, so iteration yields the
   * responses in CREATION order — the order the turns were recorded in, which
   * is also the order the local conversation history replays them in. The
   * order is not cosmetic: deleting a response has to rewind
   * {@link previousRespId} to the response created just BEFORE it (see
   * {@link deleteMessage}), and the predecessor is found by position in this
   * list.
   *
   * {@link previousRespId} is the TIP of the list (the last recorded response,
   * or null). Reset by {@link clear}.
   */
  private respIdByMessageId: Map<string, string> = new Map<string, string>();

  /**
   * Append `respId` as the response of `messageId`, keeping the ordered list a
   * faithful picture of the turns recorded so far.
   *
   * No branch pruning is needed any more: a turn whose message was deleted is
   * removed from the history by {@link deleteMessage}, and the responses API
   * no longer chains turns through `previous_response_id`, so every recorded
   * response simply follows the previous recorded one.
   */
  private recordResponse(messageId: string, respId: string): void {
    if (!messageId || !respId) {
      return;
    }
    this.respIdByMessageId.set(messageId, respId);
  }

  /**
   * The response id recorded for the message IMMEDIATELY BEFORE `messageId` in
   * the ordered list, or null when it is the first entry (or not recorded).
   */
  private responseIdBefore(messageId: string): string | null {
    let previous: string | null = null;
    for (const [id, respId] of this.respIdByMessageId) {
      if (id === messageId) {
        return previous;
      }
      previous = respId;
    }
    return null;
  }

  constructor(
    apiKey: string,
    baseUrl: string = 'https://api.openai.com/v1',
    modelName: string = 'gpt-3.5-turbo',
    prompt: AxlePrompt,
    temperature: number = 0.7,
    maxTokens: number = 131072,
    responses: boolean = false
  ) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.modelName = modelName;
    this.maxTokens = maxTokens;
    this.responses = responses;
    this.previousRespId = null;

    this.prompt = prompt;
    logger.log(`Using ${this.responses ? 'responses' : "completions"} API`);

    this.responsesClient = new OpenAI({
      baseURL: this.baseUrl,
      apiKey: this.apiKey,
    });
  }

  /**
   * The cached system prompt assembled by the AxlePrompt instance. The
   * AxlePrompt holds the skills map and rebuilds the prompt only when skills
   * are (re)loaded.
   */
  get systemPrompt(): string {
    return this.prompt.getSystemPrompt();
  }

  async chat(input: ChatInput): Promise<ChatResult> {
    const userMessage: string = input.userinput;
    const attachments: Attachment[] | undefined = input.attachments;
    const prevRespId: string | undefined = input.prevRespId;
    const messageId: string = input.messageId;
    if (prevRespId) {
      logger.log("User sets previous response id: " + prevRespId);
      this.previousRespId = prevRespId;
    }

    let retry = 1;
    while (true) {
      if (retry > 1) {
        logger.log('Retrying...');
      }
      try {
        if (this.responses) {
          // The responses API replays the recorded conversation as `input` on
          // every request, exactly like the completion API does with
          // `messages`, so the turn is recorded here once the call succeeded.
          const result = await this._callLlmResponsesApi(
            userMessage,
            attachments,
            messageId,
            prevRespId
          );
          this.recordTurn(userMessage, attachments, result.text, messageId);
          return result;
        } else {
          const messages: any[] = [{ role: 'system', content: this.systemPrompt }];

          // Completion-API history: the stored per-model history is replayed ahead of
          // the new user message. The message structure is unchanged from before.
          for (const msg of this.conversationHistory) {
            messages.push({
              role: msg.role,
              content: msg.content,
            });
          }

          messages.push({ role: 'user', content: buildUserContent(userMessage, attachments) });
          const result = await this._callLlmCompletionApi(messages);
          // Completion API only: record this turn and immediately emit the
          // updated conversation history. The message id stamped by the
          // completion call travels into the history with the assistant turn.
          this.recordTurn(userMessage, attachments, result.text, messageId);
          return result;
        }
      } catch (e: any) {
        logger.log(`Communication error: ${String(e)}`);
        retry++;
        if (retry > 3) {
          const errText = `Error communicating with LLM: ${String(e)}`;
          // Keep the recorded history consistent with what was sent, even on
          // a terminal failure; both APIs replay that history.
          const errResult: ChatResult = {
            text: errText,
            binary: null,
            respId: null,
            usage: emptyTokenUsage()
          };
          this.recordTurn(userMessage, attachments, errText, messageId);
          return errResult;
        }
      }
    }
  }

  private async _callLlmCompletionApi(messages: any[]): Promise<ChatResult> {

    const response = await this.responsesClient?.chat.completions.create({
      model: this.modelName,
      messages
    });


    if (response?.choices && response?.choices.length > 0) {
      const choice = response?.choices[0];
      if (choice.message && choice.message.content) {
        // The completion API only ever returns text; binary is always null.
        // Every result is stamped with a message id generated right here, so
        // the caller can record it into the conversation history.
        return {
          text: choice.message.content,
          binary: null,
          respId: null,
          usage: this.extractCompletionUsage(response)
        };
      }
    }

    throw new Error(`Unexpected API response format: ${JSON.stringify(response)}`);
  }

  private async _callLlmResponsesApi(
    userMessage: string,
    attachments: Attachment[] | undefined,
    messageId: string,
    externalPrevRespId?: string
  ): Promise<ChatResult> {
    const tools = [
      {
        type: 'call',
        action: 'action_name, please generate the action STRICTLY following the name inthe skills',
        thinking: 'the think trace of LLM',
        sequential: {
          prompt: 'prompt used as input for all of following tasks, NOT JUST next task, so that all of the following tasks are not missed.'
        },
        properties: [
          { name: 'property1', value: 'value1' },
          { name: 'property2', value: 'value2' }
        ]
      }
    ];

    // Like the completion API, the recorded conversation is replayed on EVERY
    // request: the history held by this model (earlier turns plus any exchanges
    // seeded by a loaded session) is sent ahead of the new turn, attachments
    // included, so it IS the context of this request. It is never cleared here
    // - only deleteMessage / clear reset it - exactly like the completion API.
    const hasHistory = this.conversationHistory.length > 0;
    if (hasHistory) {
      logger.log(`Sending conversation history, size: ${this.conversationHistory.length}`);
    }

    // A previous response id supplied by the user (the chat box control) is the
    // ONLY case in which the server-side chain is used: the request continues
    // from that response, so the local history - which belongs to a different
    // conversation - is dropped instead of being mixed into the request.
    const usingExternalPrevRespId = !!externalPrevRespId;
    if (usingExternalPrevRespId) {
      this.conversationHistory = [];
      this.respIdByMessageId.clear();
      this.previousRespId = externalPrevRespId!;
      logger.log(`Continuing from user supplied previous response id: ${this.previousRespId}`);
    }

    const kwargs: any = {
      model: this.modelName,
      instructions: this.systemPrompt,
      input: usingExternalPrevRespId
        ? buildResponsesInput(userMessage, attachments)
        : buildResponsesHistoryInput(this.conversationHistory, userMessage, attachments),
      tools,
    };
    if (usingExternalPrevRespId) {
      kwargs['previous_response_id'] = this.previousRespId;
    }

    const response = await this.responsesClient!.responses.create(kwargs);
    this.previousRespId = response.id;
    logger.log(`Response id: ${this.previousRespId}`);

    // The call SUCCEEDED (a failure throws above), so remember which response
    // this message produced; the ordered list makes every earlier turn
    // addressable by its message id.
    this.recordResponse(messageId, response.id);

    // Both APIs return the SAME shape. The responses API may additionally
    // yield an image (e.g. image_generation_call); extract it into `binary`.
    return {
      text: this.extractResponsesText(response),
      binary: this.extractResponsesImage(response),
      respId: this.previousRespId,
      usage: this.extractResponsesUsage(response)
    };
  }

  /**
   * Extract the textual output from a responses-API result. Prefers the
   * convenience `output_text`, falling back to concatenating any
   * `output_text` / `text` content parts across the `output` array.
   */
  private extractResponsesText(resp: any): string {
    if (resp && typeof resp.output_text === 'string' && resp.output_text.length > 0) {
      return resp.output_text;
    }
    let text = '';
    for (const item of (resp?.output ?? [])) {
      const parts = item?.content ?? [];
      for (const part of parts) {
        if (typeof part?.text === 'string') {
          text += part.text;
        } else if (typeof part?.output_text === 'string') {
          text += part.output_text;
        }
      }
    }
    return text;
  }

  /**
   * Extract an image (raw base64, no `data:` prefix) from a responses-API
   * result, or null when no image is present. Handles both
   * `image_generation_call` items (whose payload is in `result`) and image
   * content parts (b64 / data / result, or an `image_url.url` data URL).
   */
  private extractResponsesImage(resp: any): string | null {
    for (const item of (resp?.output ?? [])) {
      if (item?.type === 'image_generation_call' && typeof item.result === 'string') {
        return stripDataUrl(item.result);
      }
      for (const part of (item?.content ?? [])) {
        const type = typeof part?.type === 'string' ? part.type : '';
        if (typeof part?.b64 === 'string') return stripDataUrl(part.b64);
        if (typeof part?.data === 'string' && type.includes('image')) return stripDataUrl(part.data);
        if (typeof part?.result === 'string' && type.includes('image')) return stripDataUrl(part.result);
        if (typeof part?.image_url?.url === 'string') return stripDataUrl(part.image_url.url);
        if (type.includes('image') && typeof part?.image_url === 'string') return stripDataUrl(part.image_url);
      }
    }
    return null;
  }

  /**
   * Normalize the completion-API `usage` block into a {@link TokenUsage}. Reads
   * `prompt_tokens` / `completion_tokens` / `total_tokens`, plus the cache and
   * reasoning detail blocks (`prompt_tokens_details.cached_tokens`,
   * `completion_tokens_details.reasoning_tokens`). A model or gateway that does
   * not report those details simply yields 0 for them; a missing `usage` block
   * yields a zeroed usage, so the caller always gets a usable object.
   */
  private extractCompletionUsage(resp: any): TokenUsage {
    const usage = resp?.usage;
    if (!usage) {
      return emptyTokenUsage();
    }
    const promptTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
    const completionTokens =
      typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
    const cachedPromptTokens =
      typeof usage.prompt_tokens_details?.cached_tokens === 'number'
        ? usage.prompt_tokens_details.cached_tokens
        : 0;
    const reasoningTokens =
      typeof usage.completion_tokens_details?.reasoning_tokens === 'number'
        ? usage.completion_tokens_details.reasoning_tokens
        : 0;
    const totalTokens =
      typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined;
    return buildTokenUsage(
      promptTokens,
      completionTokens,
      cachedPromptTokens,
      reasoningTokens,
      totalTokens
    );
  }

  /**
   * Normalize the responses-API `usage` block into a {@link TokenUsage}, so both
   * APIs report the same shape. Reads `input_tokens` / `output_tokens` /
   * `total_tokens`, plus `input_tokens_details.cached_tokens` and
   * `output_tokens_details.reasoning_tokens`. Absent detail blocks yield 0.
   */
  private extractResponsesUsage(resp: any): TokenUsage {
    const usage = resp?.usage;
    if (!usage) {
      return emptyTokenUsage();
    }
    const promptTokens = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0;
    const completionTokens = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0;
    const cachedPromptTokens =
      typeof usage.input_tokens_details?.cached_tokens === 'number'
        ? usage.input_tokens_details.cached_tokens
        : 0;
    const reasoningTokens =
      typeof usage.output_tokens_details?.reasoning_tokens === 'number'
        ? usage.output_tokens_details.reasoning_tokens
        : 0;
    const totalTokens =
      typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined;
    return buildTokenUsage(
      promptTokens,
      completionTokens,
      cachedPromptTokens,
      reasoningTokens,
      totalTokens
    );
  }

  /**
   * Record ONE turn (the user message as sent, plus the model's reply) into the
   * per-model history. BOTH APIs use it: the completion API replays the list as
   * `messages`, the responses API as `input`, so each request carries the whole
   * conversation recorded so far.
   */
  private recordTurn(
    userMessage: string,
    attachments: Attachment[] | undefined,
    assistantText: string,
    messageId: string
  ): void {
    // Both entries carry an `id`: the user turn gets a freshly generated one and
    // the assistant turn carries the message id of the ChatResult that produced
    // it, so the chat result can be located in the history afterwards.
    this.conversationHistory.push({
      role: 'user',
      content: buildUserContent(userMessage, attachments),
      id: messageId
    });
    this.conversationHistory.push({
      role: 'assistant',
      content: assistantText,
      id: messageId
    });
  }

  /**
   * Returns the Responses API response id that the given message produced, or
   * null when that message has no recorded response (a different model handled
   * it, the call failed, or the history was cleared).
   */
  getRespIdForMessage(messageId: string): string | null {
    if (!messageId) {
      return null;
    }
    return this.respIdByMessageId.get(messageId) ?? null;
  }

  /**
   * Delete ONE request/response PAIR, identified by the user message id.
   *
   * BOTH APIs: the pair lives in {@link conversationHistory}, so every entry
   * carrying that id is dropped from the list — the next request replays the
   * history without it.
   *
   * Responses API additionally: the response recorded for this message (see
   * {@link respIdByMessageId}) is deleted through the API, best effort. The
   * server-side record is dropped only so it does not linger; a failure is
   * logged and does not undo the local removal above. When the deleted response
   * was the latest one ({@link previousRespId}), the tip is rewound to the
   * response created immediately before it, or to null when it was the first.
   * Deleting a MIDDLE response leaves the tip untouched.
   *
   * Returns true when something was actually deleted.
   */
  async deleteMessage(messageId: string): Promise<boolean> {
    if (!messageId) {
      return false;
    }

    // BOTH APIs keep the conversation locally, so the pair is dropped first and
    // the next request replays the history without it.
    const before = this.conversationHistory.length;
    this.conversationHistory = this.conversationHistory.filter((m) => m.id !== messageId);
    const removed = before - this.conversationHistory.length;
    const deleted = removed > 0;
    if (deleted) {
      logger.log(
        `Deleted ${removed} conversation entr${removed === 1 ? 'y' : 'ies'} of message ${messageId}`
      );
    }

    if (!this.responses) {
      return deleted;
    }

    const respId = this.respIdByMessageId.get(messageId) ?? null;
    if (!respId) {
      logger.log(`No response id is recorded for message ${messageId}; no server response to delete`);
      return deleted;
    }

    // Only the TIP matters locally: deleting a middle response leaves
    // previousRespId pointing at the same latest response.
    const isTip = this.previousRespId === respId;
    // The predecessor has to be read BEFORE the entry disappears: the ordered
    // list is the only place the record order is known.
    const predecessor = isTip ? this.responseIdBefore(messageId) : null;

    try {
      await this.responsesClient!.responses.delete(respId);
      logger.log(`Deleted response ${respId} of message ${messageId}`);
    } catch (e: any) {
      // The server may already have dropped it (or the id predates this
      // session). The local removal above still stands: the conversation no
      // longer contains the turn.
      logger.log(`Failed to delete response ${respId}: ${String(e)}`);
    }

    this.respIdByMessageId.delete(messageId);

    if (isTip) {
      // Rewind the tip so it keeps pointing at the latest response still
      // recorded; a null predecessor (the deleted one was the first) leaves no
      // tip.
      this.previousRespId = predecessor;
      logger.log(`Previous response id is now ${this.previousRespId ?? 'empty'}`);
    }
    return true;
  }

  clear(): void {
    logger.log(`Clearing messages of ${this.modelName}`)
    this.previousRespId = null;
    this.respIdByMessageId.clear();
    this.conversationHistory = [];
  }
}
