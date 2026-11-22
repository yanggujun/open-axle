import { Conduit, Protocol } from './conduit';
import { Model, Attachment } from './model';
import { discoverExecutors, validate, ExecutorMap, parseActionJson } from './executor';
import { buildImageUri, extractJson } from '../common/common';
import { generateMessageId } from '../common/id';
import { ExecutionResponse } from '../common/common';
import { getFullWorkingPath, getFullSkillConfig, parsePath } from './config';
import { Runtime } from '../common/common';
import { WorkingDir } from '../common/common';
import { FullSkillConfig } from '../common/common';
import { TextType } from './parser';
import { logger, truncateLogContent} from './logger';
import { ModelConfig } from './config';
import { AxlePrompt } from './prompt';


export class AxleAgent {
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

  constructor(
    modelConfig: ModelConfig,
    conduit: Conduit
  ) {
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
    if (parsed.kind === 'remote') {
      // Encode the remote location into a normalized `ssh://<serverName><path>`
      // form so downstream consumers can detect the remote context consistently.
      if (parsed.server) {
        this.workingDir = parsed;
        await this.prompt.buildOsPrompt(parsed);
        logger.log(`Working directory changed to remote server '${parsed.serverName}' at '${parsed.path}' (config resolved)`);
        this.conduit.sendMessage('', `Working directory changed to remote: ${parsed.serverName}:${parsed.path}`);
      } else {
        logger.log(`Working directory changed to remote server '${parsed.serverName}' at '${parsed.path}' but no 'ssh'/'scp' config was found`);
        this.conduit.sendMessage('', `Working directory changed to remote: ${parsed.serverName}:${parsed.path} (warning: no matching server configuration found)`);
      }
    } else {
      this.workingDir = parsed;
      await this.prompt.buildOsPrompt(parsed);
      logger.log(`Working directory changed to local path '${parsed.path}'`);
      this.conduit.sendMessage('', `Working directory changed to: ${parsed.path}`);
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
   * Request the currently running continuous task loop to stop. This only
   * raises a flag; the talk() loop checks it at each iteration and breaks
   * cleanly at the next safe point. Safe to call at any time (also when the
   * agent is idle, in which case it is a no-op until the next talk()).
   */
  requestStop(): void {
    this._stopRequested = true;
    logger.log(`Stop requested for ${this.modelName}`);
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
    this.model.clear();
    this.conduit.sendMessage('', '\nSkills reloaded and conversation reset.\n');
  }

  /**
   * Delete ONE request/response pair from the conversation, addressed by the
   * message id the UI stamped on it. The heavy lifting lives on the model
   * (local history for the completion API, a server-side delete for the
   * responses API). Returns true when something was actually removed.
   */
  async deleteMessage(messageId: string): Promise<boolean> {
    const deleted = await this.model.deleteMessage(messageId);
    logger.log(`Delete message ${messageId}: ${deleted ? 'done' : 'nothing to delete'}`);
    return deleted;
  }

  clear(): void {
    this.model.clear();
    this.conduit.sendMessage('', '\nConversation history cleared.\n');
  }

  getSkills(): string {
    const skills = this.prompt.getSkillsSummary();
    this.conduit.sendMessage('', skills);
    return skills;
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
    logger.log(`To ${this.modelName}: ${userInput}`);
    let attempt = 0;

    // Fresh task loop: clear any previous stop request and tell the UI the
    // continuous loop is now running (this enables the Stop button).
    this._stopRequested = false;
    this.conduit.sendMessage('', 'running', 'stop-state');

    // Snapshot of the stop flag, taken in the finally below BEFORE the flag is
    // cleared, so the epilogue can still distinguish a user-requested stop from
    // a normal finish (the epilogue used to read the flag before it was reset).
    let stoppedByUser = false;

    // The try/catch/finally below wraps the WHOLE turn loop, not a single
    // iteration: a finally inside the loop would re-send idle / stop-state
    // between every turn and wrongly flip the UI out of its running state. The
    // loop body intentionally keeps its original indentation so this stays a
    // minimal, review-friendly change.
    try {
      while (followup) {
        // Break out cleanly if a stop was requested (e.g. via the Stop button).
        if (this._stopRequested) {
          logger.log(`Task loop stopped by user request for ${this.modelName}`);
          this.conduit.sendMessage('', 'The task was stopped by user request.', 'md');
          break;
        }

        // Get response from agent. Both APIs return the SAME shape:
        // { text, binary }. `text` drives the normal flow; `binary`, when
        // present (responses API image output), is forwarded to the UI.
        const chatResult = await this.model.chat({ 
                                                    userinput: userInput, 
                                                    attachments: currentAttachments ,
                                                    prevRespId: prevRespId,
                                                    messageId: msgId
                                                  });
        const response = chatResult.text;

        logger.log(`${this.modelName} Response: \n${response}`);

        // If the model produced an image, push it to the UI as an 'image'
        // message (rendered as a clickable bubble in the chat log).
        if (chatResult.binary) {
          const chatResultImageUri = buildImageUri('image/png', chatResult.binary);
          this.conduit.sendMessage(msgId, '', 'image', chatResultImageUri);
        }
        const [textType, payload, text] = validate(response);
        logger.log(`Response format: ${textType}`);

        let result: ExecutionResponse | string | null = null;
        if (textType === TextType.TRUNCATED_JSON) {
          logger.log(`JSON response is truncated. attempt = ${attempt}`)
          if (attempt < 3) {
            const retryPrompt = 'The previous response is truncated, please regenerate the response and consider seperate the response into smaller pieces.';
            result = new ExecutionResponse('', retryPrompt, true, false);
            attempt += 1;
          } else {
            result = new ExecutionResponse('Unrecognized response', '', false, true);
          }
        } else if (textType === TextType.MALFORMATED_JSON) {
          logger.log(`JSON response format is incorrect. attempt = ${attempt}`)
          if (attempt < 3) {
            const retryPrompt = 'The JSON format of the previous response is incorrect, please correct the JSON format and regenerate the response.';
            result = new ExecutionResponse('', retryPrompt, true, false);
            attempt += 1;
          } else {
            result = new ExecutionResponse('Unrecognized response', '', false, true);
          }
        } else if (textType === TextType.JSON || textType == TextType.TRAILING_JSON) {
          result = await this.execute(payload, msgId) as ExecutionResponse | string;
          if (text) {
            this.conduit.sendMessage(msgId, `${text}`, 'md');
          }
        } else {
          result = new ExecutionResponse(response, '', false, true, 'md', '', true);
        }

        if (ExecutionResponse.isExecutionResponse(result)) {
          logger.log(`continue: ${result.sequential}`);
          const needPrint = result.print;
          const persist = result.persist;
          let imageUri: string | undefined = undefined;
          if (needPrint && needPrint === true && result.content) {
            if (result.format === 'image') {
              imageUri = buildImageUri(result.mimeType, result.content);
              this.conduit.sendMessage(msgId, '', result.format, imageUri);
            } else if (result.format === 'svg') {
              this.conduit.sendMessage(msgId, '', result.format, result.content);
            } else {
              const prc: Protocol = {id: msgId, message: result.content, content: '', format: result.format, signal: (persist ? 'Persistable' : ''), misc: result.misc};
              this.conduit.send(prc);
            }
          }

          followup = result.sequential;
          if (followup) {
            const nextPrompt = result.prompt;
            userInput = nextPrompt + '\n\n';
            let imageUri: string | undefined = undefined;
            if (result.format === 'image') {
              currentAttachments = [{ format: result.mimeType, content: result.content }];
              imageUri = buildImageUri(result.mimeType, result.content);
            } else {
              userInput += result.content;
              currentAttachments = undefined;
            }

            const promptLog = truncateLogContent(userInput);
            logger.log(`Auto prompt: ${promptLog}`);
            msgId = generateMessageId();
            this.conduit.sendMessage(msgId, userInput, result.format, imageUri);
          } else {
            const logContent = truncateLogContent(result.content);
            logger.log(`Result:\n${logContent}`);
          }
        } else {
          followup = false;
          if (result) {
            const rsl = JSON.stringify(result)
            logger.log(`Execution result: ${rsl}`);
            const prc: Protocol = {id: msgId, message: rsl, content: '', format: '', signal: 'Persistable', misc: {}};
            this.conduit.send(prc);
          } else {
            logger.log('Empty result');
            this.conduit.sendMessage(msgId, 'No response');
          }
        }
      } // end of while (followup)
    } catch (err) {
      // A rejected turn (e.g. a throwing skill executor) must never be silent:
      // report it here instead of letting the rejection escape talk().
      const reason = err instanceof Error ? err.message : String(err);
      logger.log(`Task loop failed for ${this.modelName}: ${reason}`);
      this.conduit.sendMessage(msgId, `Task failed: ${reason}`, 'md');
    } finally {
      // Runs on EVERY exit path: normal completion, user-requested stop, and a
      // thrown error. Snapshot the stop flag before clearing it so the epilogue
      // below can still tell a user stop apart from a natural finish, then tell
      // the UI the loop is no longer running (this disables the Stop button).
      stoppedByUser = this._stopRequested;
      this._stopRequested = false;
      this.conduit.sendMessage('', 'idle', 'stop-state');
    }

    // Only announce completion when the loop actually finished on its own.
    if (!stoppedByUser) {
      logger.log('The requested task is completed.');
      this.conduit.sendMessage(msgId, 'The requested task is completed.');
    }
    userInput = '';
    msgId = '';
    followup = true;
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
        this.conduit.sendMessage(messageId, reasoning, "reasoning");
      }
      if (action in executors) {
        logger.log(`find executor for action ${action}`)
        const actionProps: Array<{ name: string; value: unknown }> = actionJson?.properties ?? [];
        // Malformed property entries (missing `name`, or missing `value`) must not
        // break this summary: JSON.stringify(undefined) returns the *value*
        // undefined, so the old `raw.length` threw a TypeError here and aborted
        // the whole turn before any message reached the UI.
        const params = actionProps
          .filter((p) => p != null && typeof p.name === 'string')
          .map((p) => {
            const raw =
              typeof p.value === 'string'
                ? p.value
                : p.value === undefined
                  ? ''
                  : JSON.stringify(p.value) ?? '';
            const value = raw.length > 10 ? `${raw.slice(0, 10)}...` : raw;
            return `${JSON.stringify(p.name)}: ${JSON.stringify(value)}`;
          })
          .join(', ');
        this.conduit.sendMessage(messageId, `Executing ${action} with params: [${params}]`);
        const executor = executors[action];
        try {
          const response: ExecutionResponse = await executor(jsonPayload, this.runtime);
          return response;
        } catch (err) {
          // A failing executor must never leave the UI waiting for a message.
          const reason = err instanceof Error ? err.message : String(err);
          logger.log(`executor ${action} failed: ${reason}`);
          this.conduit.sendMessage(messageId, `Error executing ${action}: ${reason}`, 'md');
          return new ExecutionResponse(`Error executing ${action}: ${reason}`, '', false, true);
        }
      } else {
        logger.log('no action is defined');
        const data = extractJson(jsonPayload);
        if (data) {
          const props: Record<string, any> = {};
          for (const p of data.properties || []) {
            props[p.name] = p.value;
          }
          let content = '';
          for (const k in props) {
            if (k === 'svg') {
              this.conduit.sendMessage(messageId, '', 'svg', props[k]);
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
      logger.log(`execute() failed: ${reason}`);
      const retryPrompt =
        `The previous action JSON is malformed: ${reason}. ` +
        'Please regenerate a valid action JSON with the correct schema ' +
        '(action, thinking, need sequential(?), properties as a list of {name, value} pairs).';
      return new ExecutionResponse('', retryPrompt, true, false);
    }
  }
}
