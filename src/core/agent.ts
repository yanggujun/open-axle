import { Conduit, Protocol } from './conduit';
import { Model, ChatResult } from './model';
import {
  TokenUsage,
  TokenUsageSnapshot,
  emptyTokenUsage,
  addTokenUsage,
} from '../common/token';
import { discoverExecutors, validate, ExecutorMap, parseActionJson } from './executor';
import { Attachment, buildImageUri, extractJson } from '../common/common';
import { generateMessageId } from '../common/id';
import { ExecutionResponse } from '../common/common';
import { getFullWorkingPath, getFullSkillConfig, parsePath } from './config';
import { Runtime } from '../common/common';
import { WorkingDir, WorkingDirHistory } from '../common/common';
import { AxleSettings } from './settings';
import { FullSkillConfig } from '../common/common';
import { TextType } from './parser';
import { logger, truncateLogContent} from './logger';
import { ModelConfig } from './config';
import { AxlePrompt } from './prompt';
import { AxleSession, BinaryResponse, Session, SessionSummary } from './session';


export class AxleAgent {
  name: string;
  modelName: string;
  skillsFolder: string;
  model: Model;
  prompt: AxlePrompt;
  executors: Promise<ExecutorMap>;
  conduit: Conduit;
  /**
   * Cached parsed representation of the current working directory. It is a
   * `WorkingDir` describing either a local path or a remote `ssh://` location
   * (including the resolved server config under `server`). It is refreshed on
   * every {@link AxleAgent.cd} call and is `null` until the first cd. `baseDir`
   * is kept in sync as the string form of this value.
   */
  private workingDir: WorkingDir | undefined;
  /** Cached {@link Runtime} context built by {@link AxleAgent.buildRuntime}. */
  private runtime: Runtime | undefined;
  /** Set to true to request the running continuous task loop to stop. */
  private _stopRequested = false;

  private session: AxleSession | undefined;

  /**
   * Accumulated token usage across every chat turn of this agent, i.e. since
   * the model became active. The SESSION only knows about the live session
   * (flush() starts a fresh one), so this running total is the only place the
   * 'model total' figure can come from; the per-turn figures are read from the
   * session itself (see {@link AxleAgent.tokenUsageSnapshot}).
   */
  totalTokenUsage: TokenUsage = emptyTokenUsage();

  /** Per-model settings (working-directory history), keyed by this.name. */
  private settings: AxleSettings;

  constructor(
    modelConfig: ModelConfig,
    conduit: Conduit
  ) {
    this.name = modelConfig.name;
    // Built here, not as a field initializer: class-field initializers run
    // before the constructor body, so this.name would still be undefined and
    // every model would share the settings file of the name "undefined".
    this.settings = new AxleSettings(this.name);
    this.modelName = modelConfig.model;
    this.skillsFolder = modelConfig.skillsFolder ?? "skills";
    this.prompt = new AxlePrompt(this.skillsFolder);
    this.model = new Model(
      modelConfig.key,
      modelConfig.url,
      modelConfig.model,
      this.prompt,
      undefined,
      undefined,
      modelConfig.responses ?? false
    );

    logger.log(`starting ${this.modelName}`);
    this.executors = discoverExecutors(this.skillsFolder);
    this.conduit = conduit;
    const baseDir = modelConfig.workingDir ?? process.cwd();
    this.cd(baseDir);
  }

  /**
   * Builds the agent's {@link Runtime} context. The Runtime combines the
   * resolved {@link WorkingDir} (a local path or a remote `ssh://` location,
   * including its server config) with the full skill config returned by
   * {@link getFullSkillConfig} — ALL skill configs from `.skill.config`
   * (every skill entry with all of its `config_items`), not just a single
   * resolved config item. The result is cached in `this.runtime`. Returns
   * (and caches) `null` when the working directory is not yet set, i.e. when
   * cd has not been called yet.
   */
  buildRuntime(): void {
    if (this.workingDir) {
      this.runtime = { workingDir: this.workingDir, fullSkillConfig: getFullSkillConfig() };
    }
  }

  async cd(dir: string): Promise<void> {
    // parsePath resolves the remote server config (ssh -> scp fallback)
    // internally, so the returned WorkingDir is fully self-describing.
    const parsed = parsePath(dir);
    // Record the history FIRST, before the awaits below, so a caller that
    // queries the history right after cd() sees the new entry. Recording is a
    // no-op when the directory is not valid.
    this.settings.recordWorkingDir(parsed);
    if (parsed.kind === 'remote') {
      // Encode the remote location into a normalized `ssh://<serverName><path>`
      // form so downstream consumers can detect the remote context consistently.
      if (parsed.server) {
        this.workingDir = parsed;
        await this.prompt.buildOsPrompt(parsed);
        logger.log(`[${this.name}]: Working directory changed to remote server '${parsed.serverName}' at '${parsed.path}' (config resolved)`);
        this.conduit.sendMessage('', `Working on remote directory: ${parsed.serverName}:${parsed.path}`);
      } else {
        logger.log(`[${this.model}]: Working directory changed to remote server '${parsed.serverName}' at '${parsed.path}' but no 'ssh'/'scp' config was found`);
        this.conduit.sendMessage('', `Working on remote directory: ${parsed.serverName}:${parsed.path} (warning: no matching server configuration found)`);
      }
    } else {
      this.workingDir = parsed;
      await this.prompt.buildOsPrompt(parsed);
      logger.log(`[${this.name}]: Working directory changed to local path '${parsed.path}'`);
      this.conduit.sendMessage('', `Working on directory: ${parsed.path}`);
    }
    this.buildRuntime();
  }

  getCwd(): string{
    return getFullWorkingPath(this.workingDir);
  }

  /**
   * Expose the cached remote server configuration for the current working
   * directory. Returns the resolved skill-config `value` object when the
   * working directory is a remote `ssh://` location with a matching 'ssh'/
   * 'scp' skill config, or `null` for local paths / unresolved servers.
   */
  getRemoteConfig(): Record<string, string> | null {
    return this.workingDir && this.workingDir.kind === 'remote' ? this.workingDir.server : null;
  }

  /**
   * Expose the full cached {@link WorkingDir} describing the current working
   * directory (local or remote), or `null` if cd has not been called yet.
   */
  getWorkingDir(): WorkingDir | null {
    return this.workingDir ?? null;
  }

  /**
   * Expose this model's working-directory history (local and remote lists,
   * most recently used first). The history is owned by {@link AxleSettings}
   * and appended by {@link AxleAgent.cd}, so this never reads the file
   * directly: a single writer/reader pair keeps the in-memory and on-disk
   * copies in step.
   */
  getWorkingDirHistory(): WorkingDirHistory {
    return this.settings.getWorkingDirHistory();
  }

  /**
   * Expose the agent's cached full skill configuration (ALL skill entries from
   * `.skill.config`). The value is held on the agent's {@link Runtime}, which is
   * rebuilt on every {@link AxleAgent.cd} call. This lets callers (e.g. the
   * main-process IPC layer) reuse the agent's already-parsed config instead of
   * re-reading `.skill.config` from disk. If the runtime has not been built yet
   * (cd not called), it is built on demand; as a last resort the config is read
   * directly so the method never returns `undefined`.
   */
  getFullSkillConfig(): FullSkillConfig {
    if (!this.runtime) {
      this.buildRuntime();
    }
    return this.runtime?.fullSkillConfig ?? getFullSkillConfig();
  }

  /**
   * Re-read `.skill.config` from disk and store it on the {@link Runtime}.
   *
   * Called after the Skill Configuration dialog saves: the config lives on the
   * agent's Runtime (not in the skills themselves), so every live agent has to
   * pick up the edited document before its next skill execution. Rebuilding
   * through {@link buildRuntime} keeps the WorkingDir half of the Runtime
   * untouched while replacing the fullSkillConfig with the fresh one.
   */
  reloadSkillConfig(): void {
    this.buildRuntime();
    logger.log(`[${this.name}]: Reloaded skill configuration.`);
  }

  /**
   * List the summarized sessions stored for this agent's model.
   *
   * The summaries live in the model's CSV store, so reading them only needs an
   * {@link AxleSession} bound to the model name. The live session is reused when
   * it exists; otherwise a throwaway wrapper is built for the read alone - it is
   * NOT assigned to {@link AxleAgent.session} and it is never flushed, so a
   * listing can neither create a session nor write a row.
   */
  getAllSessions(currentFile?: string): SessionSummary[] {
    const session = this.session ?? new AxleSession(this.name);
    return session.getAll(currentFile);
  }

  /**
   * Read ONE stored session of this agent's model, WITHOUT touching the live
   * conversation.
   *
   * This is a pure read: {@link AxleSession.read} locates the record carrying
   * `sessionId`, decodes its payload and returns the session object, so the
   * caller can inspect a stored session without switching to it. The live
   * session is reused when it exists, otherwise a throwaway wrapper is built
   * for the read alone - it is NOT assigned to {@link AxleAgent.session} and it
   * is never flushed, so a read can neither create a session nor write a row.
   *
   * `fromFile` selects which store of the model's chain is read (the value a
   * listing reported as `SessionSummary.fromFile`), so a session listed from an
   * archive stays readable; omitted reads the live store. Returns `undefined`
   * when the store or the id is not there.
   */
  readSession(sessionId: string, fromFile?: string): Session | undefined {
    const session = this.session ?? new AxleSession(this.name);
    return session.read(sessionId, fromFile);
  }

  /**
   * Switch this agent to a STORED session and seed the model's history from it.
   *
   * This is the WRITE counterpart of {@link AxleAgent.readSession}: instead of
   * only inspecting a stored session, the agent continues it.
   * {@link AxleSession.load} flushes the current session first, then replaces
   * the wrapped one with the stored data under a freshly generated id, so the
   * restored conversation continues as its own record rather than editing the
   * one it came from.
   *
   * The model's history is then rebuilt from the restored turns: every turn
   * contributes its REQUEST and its RESPONSE, in stored order. The per-turn
   * `messages` (the protocol traffic of a turn) are deliberately left out - they
   * are the record of how a turn was executed, not part of the conversation to
   * replay - so the model sees the exchange itself.
   *
   * Both APIs can consume that history: the completion API replays it ahead of
   * the next user message, and the responses API sends it once as input on the
   * next request (see {@link Model.chat}).
   *
   * Returns false - leaving the live conversation untouched - when the store
   * does not exist or the id is not in it.
   */
  loadSession(sessionId: string): boolean {
    const session = this.session ?? new AxleSession(this.name);

    // Verify the stored session EXISTS before anything is cleared: clear()
    // flushes and then discards the live conversation, so running it on an id
    // that turns out to be missing would throw the current session away for
    // nothing. read() is a pure lookup (it assigns and flushes nothing), which
    // makes it the safe gate.
    if (!session.read(sessionId)) {
      return false;
    }

    // Flush and clear the current conversation first, as an explicit switch.
    // This hands the live session's turns to the store (flush writes them out
    // as their own record), drops the model's history, and resets the wrapped
    // session - which is also why load() below finds nothing left to flush and
    // cannot write a duplicate record.
    this.clear();

    if (!session.load(sessionId)) {
      return false;
    }
    this.session = session;

    // A restored session starts a NEW chain: previousRespId, the recorded
    // response ids and any history of the replaced session are all dropped
    // before the restored turns are seeded back in.
    this.model.clear();

    for (const cvs of session.conversations) {
      for (const turn of cvs.turns) {
        const request = turn.request ? turn.request.content : '';
        const response = turn.response ? turn.response.content : '';
        if (request.length > 0) {
          this.model.conversationHistory.push({ role: 'user', content: request, id: turn.msgId });
        }
        if (response.length > 0) {
          this.model.conversationHistory.push({ role: 'assistant', content: response, id: turn.msgId });
        }
      }
    }

    logger.log(
      `[${this.name}]: loaded session ${sessionId} with ${this.model.conversationHistory.length} history entr${this.model.conversationHistory.length === 1 ? 'y' : 'ies'}`
    );
    this.conduit.sendMessage('', '\nSession loaded. The conversation continues from it.\n');
    return true;
  }

  /**
   * Request the currently running continuous task loop to stop. This only
   * raises a flag; the talk() loop checks it at each iteration and breaks
   * cleanly at the next safe point. Safe to call at any time (also when the
   * agent is idle, in which case it is a no-op until the next talk()).
   */
  requestStop(): void {
    this._stopRequested = true;
    logger.log(`[${this.name}]: Stop requested for ${this.modelName}`);
  }

  /** Alias for requestStop(), used by the IPC layer. */
  stop(): void {
    this.requestStop();
  }

  /** Whether a stop has been requested for the current/last task loop. */
  isStopping(): boolean {
    return this._stopRequested;
  }

  reload(): void {
    this.prompt.reloadSkills();
    if (this.workingDir) {
      this.prompt.buildOsPrompt(this.workingDir);
    }
    if (this.session) {
      this.session.flush();
    }
    this.model.clear();
    this.conduit.sendMessage('', '\nSkills reloaded and conversation reset.\n');
  }

  /**
   * Delete ONE request/response pair from the conversation, addressed by the
   * message id the UI stamped on it.
   *
   * The model keeps the live history used by the next request (local history
   * for the completion API, a server-side delete for the responses API), while
   * the session only drops the turn from its in-memory conversation so the
   * history replayed for this agent no longer contains it. Nothing is rewritten
   * on disk: a flushed session stays as it was. Returns true when something was
   * actually removed from either side.
   */
  async deleteMessage(messageId: string): Promise<boolean> {
    let deleted = await this.model.deleteMessage(messageId);
    const session = this.session;
    if (session) {
      try {
        if (session.deleteTurn(messageId)) {
          deleted = true;
        }
      } catch (error) {
        // A failing session delete must not hide the model result: the next
        // request has already dropped the message from its own history.
        const reason = error instanceof Error ? error.message : String(error);
        logger.log(`[${this.name}]: Failed to delete message ${messageId} from the session: ${reason}`);
      }
    }
    logger.log(`[${this.name}]: Delete message ${messageId}: ${deleted ? 'done' : 'nothing to delete'}`);
    return deleted;
  }

  clear(): void {
    if (this.session) {
      this.session.flush();
    }
    this.model.clear();
    this.conduit.sendMessage('', '\nConversation history cleared.\n');
  }

  getSkills(): string {
    const skills = this.prompt.getSkillsSummary();
    this.conduit.sendMessage('', skills);
    return skills;
  }

  /**
   * Snapshot every token-usage figure the UI shows for this model.
   *
   * The three SESSION-scoped figures come from the live session, which records
   * each turn's usage on its own response: `lastTurnUsage()` for the latest
   * turn, `totalUsage()` for the whole session and `lastConversationUsage()`
   * for the conversation the agent is currently extending. `modelTotal` is the
   * agent's own {@link totalTokenUsage}, i.e. everything used since the model
   * became active - it cannot come from the session, whose flush() starts a
   * fresh one. An agent that never talked reports zeroed usage everywhere.
   */
  tokenUsageSnapshot(): TokenUsageSnapshot {
    const session = this.session;
    // The three SESSION-scoped figures all come from the session itself, which
    // records each turn's usage on its response: the latest turn, the whole
    // current session and the conversation being extended. Only the running
    // model total has to be held here, because flush() replaces the session
    // with a fresh one and the earlier spending would otherwise be lost.
    const lastTurn = session ? session.lastTurnUsage() : emptyTokenUsage();
    const sessionTotal = session ? session.totalUsage() : emptyTokenUsage();
    const lastConversation = session ? session.lastConversationUsage() : emptyTokenUsage();
    let sessionTurns = 0;
    let conversationTurns = 0;
    if (session) {
      for (const cvs of session.conversations) {
        sessionTurns += cvs.turns.length;
      }
      const conversations = session.conversations;
      const latest = conversations[conversations.length - 1];
      conversationTurns = latest ? latest.turns.length : 0;
    }
    return {
      lastTurn,
      lastConversation,
      sessionTotal,
      modelTotal: this.totalTokenUsage,
      sessionId: session ? session.sessionId : '',
      sessionTurns,
      conversationTurns,
    };
  }

  /**
   * Record the token usage of ONE chat turn: it becomes the agent's
   * {@link lastTokenUsage} and is added to the running {@link totalTokenUsage}.
   * A result that carries no usage counts as zero.
   */
  private recordTokenUsage(chatResult: ChatResult): void {
    const usage = chatResult.usage ?? emptyTokenUsage();
    // addTokenUsage recomputes the cache-hit percentage from the ACCUMULATED
    // totals rather than averaging per-turn percentages, so a turn with a huge
    // prompt outweighs a turn with a tiny one as it should.
    this.totalTokenUsage = addTokenUsage(this.totalTokenUsage, usage);
    logger.log(
      `[${this.name}]: Token usage this turn: prompt=${usage.promptTokens} (cached=${usage.cachedPromptTokens}, ${usage.cacheHitPercent}%), completion=${usage.completionTokens} (reasoning=${usage.reasoningTokens}), total=${usage.totalTokens}; accumulated total=${this.totalTokenUsage.totalTokens} (cache hit ${this.totalTokenUsage.cacheHitPercent}%)`
    );
  }

  async talk(input: { 
                      userinput: string; 
                      attachments?: { 
                        format: string; 
                        content: string }[] 
                      },
                      prevRespId: string,
                      messageId: string
            ): Promise<void> {
    let userInput = input.userinput;
    let msgId = messageId;
    // Only the first 5 attachments are kept. They are attached to the first
    // turn of the task loop; subsequent auto-prompt turns are text-only.
    let currentAttachments: Attachment[] | undefined = input.attachments?.slice(0, 5);
    let followup = true;
    logger.log(`[${this.name}]: ${userInput}`);
    let attempt = 0;
    // Path of a file a skill CREATED in the previous turn, waiting to ride on
    // the auto-prompt echo that reports the creation to the UI. That echo is
    // the message the user reads ('File <path> is created successfully.'), so
    // the Files tab is told to reveal the file from the very same bubble
    // instead of from a separate control message.
    let pendingCreatedPath = '';

    // Fresh task loop: clear any previous stop request and tell the UI the
    // continuous loop is now running (this enables the Stop button).
    this._stopRequested = false;
    const runningSignal: Protocol = { id: '', message: 'running', content: '', format: '', signal: 'state', misc: {}};
    this.conduit.send(runningSignal);
    if (!this.session) {
      this.session = new AxleSession(this.name);
    }
    this.session.newConversation();

    // Snapshot of the stop flag, taken in the finally below BEFORE the flag is
    // cleared, so the epilogue can still distinguish a user-requested stop from
    // a normal finish (the epilogue used to read the flag before it was reset).
    let stoppedByUser = false;
    let isUserMessage = true;
    let previousResponseId : string | undefined = prevRespId;

    // The try/catch/finally below wraps the WHOLE turn loop, not a single
    // iteration: a finally inside the loop would re-send idle / running
    // between every turn and wrongly flip the UI out of its running state. The
    // loop body intentionally keeps its original indentation so this stays a
    // minimal, review-friendly change.
    try {
      while (followup) {
        // Break out cleanly if a stop was requested (e.g. via the Stop button).
        if (this._stopRequested) {
          logger.log(`[${this.name}]: Task loop stopped by user request.`);
          this.conduit.sendMessage('', 'The task was stopped by user request.', 'md', undefined, this.session);
          break;
        }

        // Echo the auto prompt composed by the previous processActionCall.
        // Doing it here rather than there keeps the bubble in step with the
        // turn it belongs to: nothing is shown when a stop was just requested,
        // and the id is the one appendRequest records below. The first
        // iteration carries the user's own message (already rendered by the
        // send path), hence the flag.
        if (!isUserMessage && userInput) {
          if (pendingCreatedPath) {
            // This echo IS the message reporting the creation ('File <path> is
            // created successfully.'), so the created path rides on it as
            // misc.created and the UI reveals the file from the same bubble.
            const echo: Protocol = {
              id: msgId,
              message: userInput,
              content: '',
              format: 'md',
              signal: '',
              misc: { created: pendingCreatedPath },
            };
            pendingCreatedPath = '';
            this.conduit.send(echo);
          } else {
            this.conduit.sendMessage(msgId, userInput, 'md', undefined);
          }
        }

        // Get response from agent. Both APIs return the SAME shape:
        // { text, binary }. `text` drives the normal flow; `binary`, when
        // present (responses API image output), is forwarded to the UI.
        this.session.appendRequest(msgId, userInput, currentAttachments ?? null, isUserMessage ? 'user' : 'auto');
        const chatResult = await this.model.chat({ 
                                                    userinput: userInput, 
                                                    attachments: currentAttachments ,
                                                    prevRespId: previousResponseId,
                                                    messageId: msgId
                                                  });
        this.recordTokenUsage(chatResult);
        previousResponseId = undefined;
        isUserMessage = false;
        const response = chatResult.text;
        let binary: BinaryResponse | null = null;
        if (chatResult.binary) {
          binary = {type: "image/png", content: chatResult.binary};
        }
        this.session.appendResponse(msgId, chatResult.respId, response, binary, chatResult.usage);

        // If the model produced an image, push it to the UI as an 'image'
        // message (rendered as a clickable bubble in the chat log).
        let result: (ExecutionResponse | string | null) | undefined;
        ({ result, attempt } = await this.processLlmResponse(chatResult, msgId, response, attempt));

        // A skill that CREATED a file reports WHERE it landed in
        // misc.createdPath (see src/skills/file-creator). Remember it so the
        // message that reports the creation - the auto-prompt echo below, or
        // the immediate print inside processActionCall - carries it as
        // misc.created, and the UI reveals the file from that same bubble
        // instead of from an extra control message.
        if (ExecutionResponse.isExecutionResponse(result) && result.misc && result.misc.createdPath) {
          pendingCreatedPath = result.misc.createdPath;
        }

        ({ msgId, followup, userInput, currentAttachments } = this.processActionCall(result, msgId, followup, userInput, currentAttachments));
        this.session.save();

      } // end of while (followup)
    } catch (err) {
      // A rejected turn (e.g. a throwing skill executor) must never be silent:
      // report it here instead of letting the rejection escape talk().
      const reason = err instanceof Error ? err.message : String(err);
      logger.log(`[${this.name}]: Task loop failed: ${reason}`);
      this.conduit.sendMessage(msgId, `Task failed: ${reason}`, 'md', undefined, this.session);
    }
    stoppedByUser = this._stopRequested;
    this._stopRequested = false;
    // How many turns the user just went through: the LAST conversation of the
    // active session is the one this loop appended to, because appendRequest
    // and appendResponse always target the latest conversation. A session
    // without a conversation yet reports 0 instead of throwing.
    const conversations = this.session ? this.session.conversations : [];
    const latest = conversations[conversations.length - 1];
    const turns = latest ? latest.turns.length : 0;

    // Only announce completion when the loop actually finished on its own.
    if (!stoppedByUser) {
      logger.log(`[${this.name}]: The requested task is completed.`);
      this.conduit.sendMessage(msgId, `Conversation is completed in ${turns} turns.`);
    }
    const idleSignal: Protocol = { id: '', message: 'idle', content: '', format: '', signal: 'state', misc: {'turns': `${turns}`}};
    this.conduit.send(idleSignal);
    userInput = '';
    msgId = '';
    followup = true;
  }

  private processActionCall(result: string | ExecutionResponse, msgId: string, followup: boolean, userInput: string, currentAttachments: Attachment[] | undefined) {
    if (ExecutionResponse.isExecutionResponse(result)) {
      logger.log(`[${this.name}]: continue: ${result.sequential}`);
      // A result that ends the turn has no next-iteration echo to display it,
      // so it must be printed here. A sequential result IS displayed - by the
      // auto-prompt echo at the top of the next turn - EXCEPT for the rich
      // formats, which cannot ride in that text echo: an image needs its URI,
      // and a diff needs misc.origin / misc.new / misc.path to be painted.
      // Note this no longer consults result.print: the decision now follows
      // from `sequential`, so a skill cannot accidentally hide its own output.
      const richFormat =
        result.format === 'image' || result.format === 'svg' || result.format === 'diff';
      const needPrint = !result.sequential || richFormat;
      const persist = result.persist;
      let imageUri: string | undefined = undefined;
      if (needPrint && result.content) {
        if (result.format === 'image') {
          imageUri = buildImageUri(result.mimeType, result.content);
          this.conduit.sendMessage(msgId, '', result.format, imageUri, this.session);
        } else if (result.format === 'svg') {
          this.conduit.sendMessage(msgId, '', result.format, result.content, this.session);
        } else {
          const fmt = result.format ? result.format : 'md';
          // A skill that created a file reported it in misc.createdPath: the
          // message that announces the creation carries it as misc.created so
          // the UI reveals the file from this very bubble.
          const misc = { ...(result.misc ?? {}) } as Record<string, string>;
          if (misc.createdPath) {
            misc.created = misc.createdPath;
          }
          const prc: Protocol = { id: msgId, message: result.content, content: '', format: fmt, signal: (persist ? 'Persistable' : ''), misc };
          this.conduit.send(prc, this.session);
        }
      }

      followup = result.sequential;
      if (followup) {
        const nextPrompt = result.prompt;
        userInput = nextPrompt + '\n\n';
        if (result.format === 'image') {
          currentAttachments = [{ format: result.mimeType, content: result.content }];
        } else {
          userInput += result.content;
          currentAttachments = undefined;
        }

        // The auto prompt is echoed by the loop itself at the top of the next
        // turn (see talk()), so it is NOT sent here - sending it in both places
        // rendered the same text twice. Only the id has to be allocated now:
        // the echo and the appendRequest of the next turn share it.
        msgId = generateMessageId();
      }
    } else {
      followup = false;
      if (result) {
        const rsl = JSON.stringify(result);
        const prc: Protocol = { id: msgId, message: rsl, content: '', format: 'md', signal: 'Persistable', misc: {} };
        this.conduit.send(prc, this.session);
      } else {
        logger.log(`[${this.name}]: Empty result`);
        this.conduit.sendMessage(msgId, 'No response', '', undefined, this.session);
      }
    }
    return { msgId, followup, userInput, currentAttachments };
  }

  private async processLlmResponse(chatResult: ChatResult, msgId: string, response: string, attempt: number) {
    if (chatResult.binary) {
      const chatResultImageUri = buildImageUri('image/png', chatResult.binary);
      this.conduit.sendMessage(msgId, '', 'image', chatResultImageUri, this.session);
    }
    const [textType, payload, text] = validate(response);
    logger.log(`[${this.name}]: Response format: ${textType}`);

    let result: ExecutionResponse | string | null = null;
    if (textType === TextType.TRUNCATED_JSON) {
      logger.log(`[${this.name}]: JSON response is truncated. attempt = ${attempt}. Truncated JSON:\n${response}`);
      if (attempt < 3) {
        const retryPrompt = 'The previous response is truncated, please regenerate the response and consider seperate the response into smaller pieces.';
        result = new ExecutionResponse('', retryPrompt, true, false);
        attempt += 1;
      } else {
        result = new ExecutionResponse('Unrecognized response', '', false, true);
      }
    } else if (textType === TextType.MALFORMATED_JSON) {
      logger.log(`[${this.name}]: JSON response format is incorrect. attempt = ${attempt}. Malformed JSON:\n${response}`);
      if (attempt < 3) {
        const retryPrompt = 'The JSON format of the previous response is incorrect, please correct the JSON format and regenerate the response.';
        result = new ExecutionResponse('', retryPrompt, true, false);
        attempt += 1;
      } else {
        result = new ExecutionResponse('Unrecognized response', '', false, true);
      }
    } else if (textType === TextType.XML) {
      // The response is a well-formed XML document rather than action JSON. The
      // WHOLE string is logged so the offending payload can be inspected, and
      // the model is asked to re-emit the same content as action JSON.
      logger.log(`[${this.name}]: XML response received instead of JSON. attempt = ${attempt}. XML:\n${response}`);
      if (attempt < 3) {
        const retryPrompt = 'Please regenerate previous response in action JSON';
        result = new ExecutionResponse('', retryPrompt, true, false);
        attempt += 1;
      } else {
        result = new ExecutionResponse('Unrecognized response', '', false, true);
      }
    } else if (textType === TextType.JSON || textType == TextType.TRAILING_JSON) {
      result = await this.execute(payload, msgId) as ExecutionResponse | string;
      // A sequential result is handed back to the LLM to decide what to do
      // next, so its trailing text must NOT be printed to the UI here.
      if (text) {
        this.conduit.sendMessage(msgId, `${text}`, 'md', undefined, this.session);
      }
    } else {
      result = new ExecutionResponse(response, '', false, true, 'md', '', true);
    }
    return { result, attempt };
  }

  async execute(
    jsonPayload: string,
    messageId: string
  ): Promise<ExecutionResponse | null> {
    // The whole body is wrapped in try/catch. It intentionally keeps its
    // original indentation: TypeScript ignores indentation and re-indenting
    // would bury the real change in whitespace noise. Any failure here - most
    // importantly the malformed-JSON throw from parseActionJson - becomes a
    // sequential ExecutionResponse asking the model to regenerate its payload,
    // so a bad payload can no longer end the turn silently.
    try {
      const executors = await this.executors;
      const actionJson = parseActionJson(jsonPayload);
      const action = actionJson?.action;
      const reasoning = actionJson?.thinking;
      if (reasoning) {
        this.conduit.sendMessage(messageId, reasoning, "reasoning", undefined, this.session);
      }
      if (action in executors) {
        logger.log(`[${this.name}]: find executor for action ${action}`)
        const actionProps: Array<{ name: string; value: unknown }> = actionJson?.properties ?? [];
        // Malformed property entries (missing `name`, or missing `value`) must not
        // break this summary: JSON.stringify(undefined) returns the *value*
        // undefined, so the old `raw.length` threw a TypeError here and aborted
        // the whole turn before any message reached the UI.
        // The full command is NOT crammed into the bubble any more: the bubble
        // keeps a one-line caption and the whole name/value list travels as the
        // `content` of an 'exec_action' message, which the UI reveals as a
        // TOOLTIP on the bubble (see renderMessageInto). A single value is still
        // cut at 300 characters - a command in a tooltip is useful, a 50KB one
        // is not - and the cut is marked with a trailing '...'.
        const ACTION_VALUE_MAX = 300;
        const contentLines = actionProps
          .filter((p) => p != null && typeof p.name === 'string')
          .map((p) => {
            const raw =
              typeof p.value === 'string'
                ? p.value
                : p.value === undefined
                  ? ''
                  : JSON.stringify(p.value) ?? '';
            const value =
              raw.length > ACTION_VALUE_MAX ? `${raw.slice(0, ACTION_VALUE_MAX)}...` : raw;
            return `${p.name}: ${value}`;
          });
        this.conduit.sendMessage(
          messageId,
          `Executing ${action}...`,
          'exec_action',
          contentLines.join('\n'),
          this.session
        );
        const executor = executors[action];
        try {
          const response: ExecutionResponse = await executor(jsonPayload, this.runtime);
          // A skill that CREATED a file reports its path in misc.createdPath.
          // No separate control message is sent here: talk() attaches that path
          // to the message that reports the creation (the auto-prompt echo), so
          // one bubble both announces the file and reveals it in the 'Files'
          // tab.
          return response;
        } catch (err) {
          // A failing executor must never leave the UI waiting for a message.
          const reason = err instanceof Error ? err.message : String(err);
          logger.log(`[${this.name}]: executor ${action} failed: ${reason}`);
          this.conduit.sendMessage(messageId, `Error executing ${action}: ${reason}`, 'md', undefined, this.session);
          return new ExecutionResponse(`Error executing ${action}: ${reason}`, '', false, true);
        }
      } else {
        logger.log(`[${this.name}]: no action is defined`);
        const data = extractJson(jsonPayload);
        if (data) {
          const props: Record<string, any> = {};
          for (const p of data.properties || []) {
            props[p.name] = p.value;
          }
          let content = '';
          for (const k in props) {
            if (k === 'svg') {
              logger.log(`[${this.name}]: receiving svg image...`)
              this.conduit.sendMessage(messageId, '', 'svg', props[k], this.session);
            } else {
              content += `### ${k}:\n\n${props[k]}\n\n`;
            }
          }
          let toPrint = false;
          if (Object.keys(props).length > 0) {
            toPrint = true;
          }
          return new ExecutionResponse(content, '', false, toPrint, "md", '', true);
        } else {
          return new ExecutionResponse('', '', false, true);
        }
      }
    } catch (err) {
      // parseActionJson now throws on malformed input, and anything else that
      // escapes the body (a bad payload, an unexpected failure) must not kill
      // the turn: report it and hand the model a sequential prompt asking it
      // to regenerate a well-formed action JSON.
      const reason = err instanceof Error ? err.message : String(err);
      logger.log(`[${this.name}]: execute() failed: ${reason}`);
      const retryPrompt =
        `The previous action JSON is malformed: ${reason}. ` +
        'Please regenerate a valid action JSON with the correct schema ' +
        '(action, thinking, need sequential(?), properties as a list of {name, value} pairs).';
      return new ExecutionResponse('', retryPrompt, true, false);
    }
  }
}
