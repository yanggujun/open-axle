import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import { FullSkillConfig, WorkingDir, WorkingDirHistory } from './common/common';
// Type-only: the snapshot shape travels over IPC, only the renderer needs to
// name it, so no runtime import is pulled into the preload bundle.
import type { TokenUsage, TokenUsageSnapshot } from './common/token';
// Command-line session types. Type-only, like the token import above: the
// embedded command line is run by MAIN (src/cmdSession.ts), so the preload
// bundle only needs the shapes that travel back over IPC. 'common/cmd' is
// deliberately dependency-free (no fs, no child_process) so this import cannot
// pull main-process code into the sandbox.
import type {
  CmdCompleteResult,
  CmdDataEvent,
  CmdRunResult,
  CmdStartResult
} from './common/cmd';

/** Model configuration shape (must match src/core/llm.ts). */
export interface ModelConfig {
  name: string;
  url: string;
  key: string;
  model: string;
  skillsFolder: string;
  responses?: boolean;
  active?: boolean;
}

/**
 * Broadcast payload forwarded from the main process to the renderer.
 * modelName identifies which tab/agent the message belongs to.
 */
export interface AxleBroadcast {
  /**
   * Conduit Protocol `id`: the uuid of the message that produced this
   * broadcast. The renderer stamps it onto the message bubble as
   * `data-message-id`, so a rendered message can be traced back to the turn
   * that generated it. Empty for non-conversational messages (e.g. the
   * 'running' / 'idle' state signals).
   */
  id?: string;
  message: string;
  format?: string;
  modelName?: string;
  /**
   * Sidecar payload carried by the conduit Protocol `content` (e.g. a
   * ready-to-embed `data:` URI for image/file results).
   */
  content?: string;
  /**
   * Conduit Protocol `signal`. When it is 'persistable' the chat log offers
   * hover buttons to save the message into the working directory or into its
   * `.axle/skills` folder as a skill.
   */
  signal?: string;
  /**
   * Conduit Protocol `misc` metadata. For a `format === 'diff'` message (a
   * successful `change_file` operation) this carries `origin` — the file text
   * BEFORE the change — and `new` — the file text AFTER the change.
   */
  misc?: Record<string, string>;
}

/**
 * A remote server entry discovered from the 'ssh' / 'scp' skills in
 * .skill.config. Mirrors the RemoteServer interface in src/core/executor.ts.
 * `name` is the config item name used by the ssh/scp skills to look it up.
 */
export interface RemoteServer {
  name: string;
  skill: string;
  host?: string;
  port?: string;
  userName?: string;
  authType?: string;
}

/**
 * One changed file reported by `git status`.
 *
 * `status` is the two porcelain state columns with surrounding spaces removed
 * ('M', 'A', 'D', 'R', '??', ...), so the git view can group and colour the row
 * without re-parsing git's output.
 */
export interface GitChange {
  path: string;
  status: string;
}

/** A repository found one level below the working directory. */
export interface GitSubRepo {
  name: string;
  path: string;
}

/**
 * Verdict of the git probe for a working directory.
 *
 * `kind` says what the UI should do next: 'repo' means the directory itself is
 * inside a repository (so its changes can be listed at once), 'subrepos' means
 * it only CONTAINS repositories one level down (so one must be picked) and
 * 'none' means neither, which is reported as a plain message.
 */
export interface GitScanResult {
  ok: boolean;
  installed: boolean;
  kind: 'repo' | 'subrepos' | 'none';
  dir: string;
  /** Repository root when `kind` is 'repo' (absolute path). */
  repoRoot?: string;
  /** Repositories found directly below `dir` when `kind` is 'subrepos'. */
  repos?: GitSubRepo[];
  /** Set when the directory could not be inspected at all (e.g. 'remote'). */
  reason?: 'remote';
}

/** Result of reading a repository's changed files. */
export interface GitStatusResult {
  ok: boolean;
  branch?: string;
  repoRoot?: string;
  changes?: GitChange[];
  error?: string;
}

/**
 * Result of DISCARDING one changed file's changes (the git view's reset
 * action).
 *
 * `removed` is true when the file itself was taken off the working tree rather
 * than restored to its HEAD content - i.e. the file was untracked, or staged
 * as a new addition, so `git checkout`/`git restore` has no version to bring
 * back and deleting it is what 'discard' means. A caller that wants to say so
 * in its UI reads this flag; the list itself never needs it, because either
 * outcome leaves the file with no changes.
 */
export interface GitResetFileResult {
  ok: boolean;
  removed?: boolean;
  error?: string;
}

/**
 * ONE commit of the branch history shown by the git view's History pane.
 *
 * `own` tells the two halves of the story apart: a commit made ON the current
 * branch (after it forked) or one inherited from the PARENT branch it forked
 * from. The renderer paints an inherited row with its `branch` tag so the
 * reader can see where the history came from before the split.
 */
export interface GitLogCommit {
  hash: string;
  shortHash: string;
  author: string;
  date: string;
  subject: string;
  own: boolean;
  branch: string;
}

/**
 * Result of reading a branch's history.
 *
 * `branch` is the current branch, `parent` the branch it most likely forked
 * from (the configured upstream, else the usual trunk name) and `forkPoint`
 * the commit they share - the boundary between `own` commits and inherited
 * ones. A repository without a usable parent still returns a plain log of the
 * current branch.
 */
export interface GitLogResult {
  ok: boolean;
  branch?: string;
  parent?: string;
  forkPoint?: string;
  commits?: GitLogCommit[];
  error?: string;
}

/**
 * Both versions of ONE changed file, for the git view's whole-file diff.
 *
 * The diff is computed in the RENDERER (renderDiffInto does the side-by-side
 * layout and the word-level highlighting), so main only has to deliver the two
 * texts: `before` is the HEAD version, `after` the working-tree version. Either
 * may be EMPTY, which is how a newly added file (no HEAD version) and a deleted
 * one (no working-tree version) are expressed - an absent side of a diff is not
 * an error.
 *
 * `binary` is set when a side could not be read as text; `error` carries a
 * message for a genuine failure (git refused, file too large to compare).
 */
export interface GitFileDiffResult {
  ok: boolean;
  before?: string;
  after?: string;
  binary?: boolean;
  error?: string;
}

/**
 * ONE file changed by a single commit, for the files listed under a commit in
 * the git view's History pane.
 *
 * `status` is the name-status letter git reports for the change ('M', 'A', 'D',
 * 'R', ...), so the pane can reuse the very same badge colours the changed-file
 * list uses.
 */
export interface GitCommitFile {
  path: string;
  status: string;
}

/** Result of listing the files a single commit changed. */
export interface GitCommitFilesResult {
  ok: boolean;
  files?: GitCommitFile[];
  error?: string;
}

/**
 * Raw protocol message kept with a stored turn.
 *
 * Mirrors the conduit Protocol, narrowed to the fields the 'Sessions' tab can
 * render; every field is optional because only what the turn actually recorded
 * is carried. Declared here (not imported) so the renderer bundle stays free of
 * the main-process modules.
 */
export interface StoredProtocol {
  id?: string;
  format?: string;
  content?: string;
  message?: string;
  signal?: string;
  misc?: Record<string, string>;
}

/** Request half of a stored turn (mirrors TurnRequest in src/core/session.ts). */
export interface StoredTurnRequest {
  content: string;
  from?: string;
}

/** Binary sidecar of a stored response (image/file result). */
export interface StoredBinaryResponse {
  type: string;
  content: string;
}

/** Response half of a stored turn (mirrors TurnResponse in src/core/session.ts). */
export interface StoredTurnResponse {
  respId: string | null;
  content: string;
  binary: StoredBinaryResponse | null;
  /**
   * Token usage of this turn, as reported by the model. Absent/null on turns
   * stored before usage was tracked, so readers must treat it as optional.
   */
  usage?: TokenUsage | null;
}

/** One request/response exchange of a stored conversation. */
export interface StoredTurn {
  msgId: string;
  request: StoredTurnRequest;
  response: StoredTurnResponse;
  messages: StoredProtocol[];
}

/** A stored conversation groups the turns that share one user message id. */
export interface StoredConversation {
  cvsId: string;
  turns: StoredTurn[];
}

/**
 * A stored session as returned by readSession: the session JSON scheme written
 * by AxleSession.flush, mirrored from Session in src/core/session.ts.
 */
export interface StoredSession {
  sessionId: string;
  timestamp: string;
  conversations: StoredConversation[];
}

/**
 * The API surface exposed to the renderer as `window.axle`. All heavy lifting
 * (AxleAgent, skill discovery/execution, fs, dialog) lives in the MAIN process;
 * the renderer only talks to it over IPC.
 */
const axleApi = {
  /** Return all configured LLM models. */
  getModels: (): Promise<ModelConfig[]> => ipcRenderer.invoke('axle:getModels'),

  /**
   * Open an http(s) URL in the operating system's default browser.
   *
   * The renderer is sandboxed and cannot reach the OS, so the request is
   * forwarded to the MAIN process, which validates the URL again and hands it
   * to shell.openExternal. Chat messages render plain <a href> links; every
   * click on one is routed here instead of navigating the app window.
   * Resolves true when the URL was accepted and passed to the OS.
   */
  openExternal: (url: string): Promise<boolean> =>
    ipcRenderer.invoke('axle:openExternal', url),



  /** Add a new model and persist it to .llm.config. Returns the updated list. */
  addModel: (model: ModelConfig): Promise<ModelConfig[]> =>
    ipcRenderer.invoke('axle:addModel', model),

  /**
   * Update an EXISTING model and persist the change. `modelName` is the
   * immutable key: it identifies the entry and is never modified, so only the
   * settings carried by `patch` (url/key/model/skillsFolder/responses) can
   * change. Returns the updated list of all models.
   */
  updateModel: (modelName: string, patch: Partial<ModelConfig>): Promise<ModelConfig[]> =>
    ipcRenderer.invoke('axle:updateModel', modelName, patch),

  /**
   * Ask the MAIN process to list the models a provider exposes, by calling the
   * OpenAI-compatible `<baseUrl>/v1/models` endpoint with the supplied API key
   * (sent as an 'Authorization: Bearer <key>' header).
   * Resolves { ok, models, error }: `models` holds the sorted model ids and
   * `error` is a short message to display when `ok` is false.
   */
  listModels: (
    baseUrl: string,
    apiKey: string
  ): Promise<{ ok: boolean; models: string[]; error?: string }> =>
    ipcRenderer.invoke('axle:listModels', baseUrl, apiKey),

  /** Return only the ACTIVE (open) models. */
  getActiveModels: (): Promise<ModelConfig[]> => ipcRenderer.invoke('axle:getActiveModels'),

  /** Toggle a model's active (open) flag. Returns whether it was updated. */
  setModelActive: (modelName: string, active: boolean): Promise<boolean> =>
    ipcRenderer.invoke('axle:setModelActive', modelName, active),

  /**
   * Send a user message to the agent bound to the given model name, with an
   * OPTIONAL list of base64 image attachments ([{ format, content }]) and an
   * OPTIONAL 'previous response id' (Responses API chaining).
   */
  talk: (
    text: string,
    modelName?: string,
    attachments?: { format: string; content: string }[],
    prevRespId?: string,
    messageId?: string
  ): Promise<void> =>
    ipcRenderer.invoke('axle:talk', text, modelName, attachments, prevRespId, messageId),

  /**
   * Delete the request/response PAIR identified by a message id: the local
   * conversation turns for a completion-API model, or the stored response on
   * the server for a responses-API model. Resolves true when something was
   * removed.
   */
  deleteMessage: (messageId: string, modelName?: string): Promise<boolean> =>
    ipcRenderer.invoke('axle:deleteMessage', messageId, modelName),

  /**
   * Read the token-usage snapshot of the agent bound to `modelName`.
   *
   * Returns the four figures the odometer tooltip shows — the last turn, the
   * latest conversation, the whole current session and the model total since
   * it became active — all in the same {@link TokenUsage} shape. A model with
   * no agent yet resolves a zeroed snapshot instead of failing.
   */
  getTokenUsage: (modelName?: string): Promise<TokenUsageSnapshot> =>
    ipcRenderer.invoke('axle:token-usage', modelName),

  /**
   * Save a model-returned image (given as an image data URL) into the agent's
   * current working directory. When `fileName` is supplied the image is saved
   * under that name; the MAIN process sanitizes it and REFUSES to overwrite an
   * existing file, in which case it resolves { ok: false, error }.
   * Returns { ok, path?, fileName?, error? }.
   */
  saveImage: (
    dataUrl: string,
    modelName?: string,
    fileName?: string,
    targetDir?: string
  ): Promise<{ ok: boolean; path?: string; fileName?: string; error?: string }> =>
    ipcRenderer.invoke('axle:saveImage', dataUrl, modelName, fileName, targetDir),

  /**
   * Save the text of a 'persistable' chat message into the agent's working
   * directory under a user-chosen name. With `asSkill` true the file is
   * written into `<workingDir>/.axle/skills` instead (the folder is created when it
   * does not exist). LOCAL and remote (ssh://) working dirs are both
   * supported; an existing file is never overwritten, in which case it
   * resolves { ok: false, error }.
   */
  savePromptFile: (
    content: string,
    modelName?: string,
    fileName?: string,
    asSkill?: boolean,
    targetDir?: string
  ): Promise<{ ok: boolean; path?: string; fileName?: string; error?: string }> =>
    ipcRenderer.invoke('axle:savePromptFile', content, modelName, fileName, asSkill, targetDir),

  /** Switch the active agent/tab to the given model name. */
  switchAgent: (modelName: string): Promise<void> =>
    ipcRenderer.invoke('axle:switchAgent', modelName),

  /** Ask the agent to emit its skills summary (delivered via onBroadcast). */
  getSkills: (modelName: string): Promise<string> => ipcRenderer.invoke('axle:getSkills', modelName),

  /** Reload skills and reset the conversation. */
  reload: (modelName: string): Promise<void> => ipcRenderer.invoke('axle:reload', modelName),

  /** Clear the conversation history. */
  clear: (modelName: string): Promise<void> => ipcRenderer.invoke('axle:clear', modelName),

  /**
   * List the stored session summaries (newest first) of a model.
   *
   * `currentFile` selects which store of the model's chain to read: omitted
   * reads the live store, the live store's name reads its newest archive, and
   * an archive's name reads the next older archive. Each summary reports the
   * file it came from (`fromFile`) and whether older stores remain (`hasMore`).
   */
  getAllSessions: (
    modelName?: string,
    currentFile?: string
  ): Promise<
    { sessionId: string; timestamp: string; description: string; fromFile: string; hasMore: boolean }[]
  > => ipcRenderer.invoke('axle:getAllSessions', modelName, currentFile),

  /**
   * Read ONE stored session of a model by its id, for the 'Sessions' tab.
   *
   * The read is pure: the main process locates the record, decodes its payload
   * and returns the session object, without switching the live session or
   * writing to the store. `fromFile` names the store a listing reported
   * (`SessionSummary.fromFile`), so a session listed from an archive stays
   * readable; omitted reads the live store.
   *
   * Resolves { ok: true, session } or { ok: false, error } - a missing record
   * and a broken payload both surface as a message instead of a rejection.
   */
  readSession: (
    modelName: string | undefined,
    sessionId: string,
    fromFile?: string
  ): Promise<{ ok: boolean; session?: StoredSession; error?: string }> =>
    ipcRenderer.invoke('axle:readSession', modelName, sessionId, fromFile),

  /**
   * Switch a model's agent to ONE stored session, for the 'Sessions' tab.
   *
   * Unlike {@link readSession} this DOES change the live conversation: the main
   * process flushes the current session, replaces it with the stored one under
   * a new id, and replays the stored turns - their requests and responses only,
   * not their protocol messages - into the model's history, so the next message
   * continues that conversation.
   *
   * Resolves { ok: true } or { ok: false, error }; a missing record surfaces as
   * a message instead of a rejection.
   */
  loadSession: (
    modelName: string | undefined,
    sessionId: string
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:loadSession', modelName, sessionId),

  /** Change the working directory used by the agent. */
  cd: (dir: string, modelName: string): Promise<boolean> => ipcRenderer.invoke('axle:cd', dir, modelName),

  /**
   * Request that the agent stop its currently running continuous task loop.
   * Returns whether an agent was found for the given model name.
   */
  stop: (modelName?: string): Promise<boolean> => ipcRenderer.invoke('axle:stop', modelName),

  /** Validate that a path exists and is a directory (dialog shown in main). */
  validateDir: (dir: string): Promise<boolean> =>
    ipcRenderer.invoke('axle:validateDir', dir),

  /** Return the default working directory (from main process). */
  getDefaultDir: (): Promise<string> => ipcRenderer.invoke('axle:getDefaultDir'),

  /** List subdirectories of the given directory. */
  listDir: (dir: string): Promise<string[]> => ipcRenderer.invoke('axle:listDir', dir),

  /**
   * List a LOCAL directory's entries (BOTH files and folders), in a stable
   * order (folders first, then files). Used by the right-side dock's 'Files'
   * tab to render the working directory's sub-folders and files as a tree.
   * Remote (ssh://) paths return an empty array (listing over SSH is handled
   * separately by the folder-selection dialog).
   */
  listEntries: (dir: string): Promise<{ name: string; type: 'file' | 'folder' }[]> =>
    ipcRenderer.invoke('axle:listEntries', dir),

  /**
   * Probe git for a directory (the model's working directory when `dir` is
   * omitted): whether git is installed, whether the directory is inside a
   * repository, and - failing that - which IMMEDIATE sub-directories are
   * repositories. The Files tab's git view calls this first and narrates the
   * verdict before listing anything.
   */
  gitScan: (dir?: string, modelName?: string): Promise<GitScanResult> =>
    ipcRenderer.invoke('axle:gitScan', dir, modelName),

  /**
   * Read the changed files of a repository, together with its current branch.
   * `repoDir` is the path the scan reported (a repository root or any directory
   * inside one).
   *
   * A workspace path (ssh://) is read ON THE SERVER over the same cached SSH
   * connection the Files tab browses with; `modelName` only selects which
   * agent's skill config resolves the server, exactly as it does for the scan.
   */
  gitStatus: (repoDir: string, modelName?: string): Promise<GitStatusResult> =>
    ipcRenderer.invoke('axle:gitStatus', repoDir, modelName),

  /**
   * Read the HISTORY of the current branch: its own commits, newest first,
   * followed by the commits it inherited from the branch it forked from.
   *
   * The split point is a real git fork point (merge-base against the likely
   * parent branch), so the pane shows where this branch started - the parent's
   * commits BEFORE that point - alongside everything done on it since. A
   * repository without a usable parent still returns its plain log, so the
   * pane is never empty just because no trunk branch could be found.
   *
   * A workspace path (ssh://) is read ON THE SERVER over the same cached SSH
   * connection the status call uses; `modelName` only picks which agent's
   * skill config resolves the server.
   */
  gitLog: (repoDir: string, modelName?: string): Promise<GitLogResult> =>
    ipcRenderer.invoke('axle:gitLog', repoDir, modelName),

  /**
   * Read BOTH versions of one changed file, so the git view can show the diff
   * of the whole file instead of only its status letter.
   *
   * `repoDir` is the repository the scan reported and `filePath` the
   * repo-relative path of one row (exactly the `path` a change carries), so the
   * two together identify the file without the renderer having to join paths
   * itself. A workspace path (ssh://) is read ON THE SERVER, over the same
   * cached SSH connection the status call uses.
   *
   * Resolves { ok, before, after } - the HEAD text and the working-tree text,
   * either of which may be empty for an added or a deleted file - or
   * { ok: false, error } when the file cannot be compared (binary content, too
   * large to diff, or git refusing to read it).
   */
  gitFileDiff: (
    repoDir: string,
    filePath: string,
    modelName?: string
  ): Promise<GitFileDiffResult> =>
    ipcRenderer.invoke('axle:gitFileDiff', repoDir, filePath, modelName),

  /**
   * DISCARD every change of one changed file, so it leaves the git view's list.
   *
   * `repoDir` and `filePath` mean exactly what they mean for gitFileDiff: the
   * repository the scan reported plus one row's repo-relative `path`. What
   * happens to the file depends on what kind of change it carries, and the MAIN
   * process decides that from `git status --porcelain` rather than from the
   * row's badge, so the outcome cannot drift from git's own verdict:
   *
   *  - an UNTRACKED file (or one staged as a new addition) has no committed
   *    version to go back to, so discarding it DELETES it;
   *  - any other change (modified, deleted, renamed, staged edits) is restored
   *    from HEAD, both in the index and in the working tree.
   *
   * This is destructive and cannot be undone, so the caller asks the reader to
   * confirm first (see attachRowViewAction in src/gitView.ts). A workspace path
   * (ssh://) is reset ON THE SERVER, over the same cached SSH connection the
   * other git calls use.
   *
   * Resolves { ok, removed } - `removed` is true when the file itself was
   * deleted rather than restored - or { ok: false, error }.
   */
  gitResetFile: (
    repoDir: string,
    filePath: string,
    modelName?: string
  ): Promise<GitResetFileResult> =>
    ipcRenderer.invoke('axle:gitResetFile', repoDir, filePath, modelName),

  /**
   * List the files ONE commit changed, for the git view's History pane.
   *
   * `commit` is the full commit hash a History row carries. The pane expands the
   * row into the files that commit touched, so a reader can drill from a commit
   * into its changes without leaving the view. A workspace path (ssh://) is read
   * ON THE SERVER, over the same cached SSH connection gitStatus uses.
   *
   * Resolves { ok, files } with one { path, status } row per file, or
   * { ok: false, error }.
   */
  gitCommitFiles: (
    repoDir: string,
    commit: string,
    modelName?: string
  ): Promise<GitCommitFilesResult> =>
    ipcRenderer.invoke('axle:gitCommitFiles', repoDir, commit, modelName),

  /**
   * Read BOTH versions of one file at a single COMMIT, for the git view's
   * whole-file diff of a file listed under a History row.
   *
   * Unlike gitFileDiff (which compares HEAD against the working tree) this
   * compares `commit^` against `commit`, so the diff shows exactly what that
   * commit changed. `before` and `after` may each be empty for a root commit or
   * an added/deleted file. A workspace path (ssh://) is read ON THE SERVER.
   *
   * Resolves { ok, before, after } or { ok: false, error }.
   */
  gitCommitFileDiff: (
    repoDir: string,
    commit: string,
    filePath: string,
    modelName?: string
  ): Promise<GitFileDiffResult> =>
    ipcRenderer.invoke('axle:gitCommitFileDiff', repoDir, commit, filePath, modelName),

  /**
   * List sub-directories of a directory on a REMOTE server, over SSH. Used by
   * the folder-selection dialog's 'remote' tab to browse the remote home dir
   * exactly like the local tab uses listDir. `serverName` matches a
   * RemoteServer.name from getRemoteServers(); an empty `remotePath` starts
   * from the login (home) directory.
   */
  listRemoteDir: (
    serverName: string,
    remotePath?: string,
    includeFiles?: boolean,
    modelName?: string
  ): Promise<{ path: string; dirs: string[]; error: string }> =>
    ipcRenderer.invoke('axle:listRemoteDir', serverName, remotePath, includeFiles, modelName),

  /** Get the working directory for a model. */
  getWorkingDir: (modelName: string): Promise<string | undefined> =>
    ipcRenderer.invoke('axle:getWorkingDir', modelName),

  /**
   * Classify a model's persisted working directory as 'remote' (an ssh:// URL)
   * or 'local'. Used by the folder-selection dialog to decide which tab to
   * open when it is shown.
   */
  getWorkingDirInfo: (
    modelName?: string
  ): Promise<WorkingDir> => ipcRenderer.invoke('axle:getWorkingDirInfo', modelName),

  /**
   * Return this model's working-directory history (local and remote lists,
   * most recently used first). Used by the folder-selection dialog to populate
   * the history drop-down next to the path label.
   */
  getWorkingDirHistory: (modelName?: string): Promise<WorkingDirHistory> =>
    ipcRenderer.invoke('axle:getWorkingDirHistory', modelName),

  /** Set/persist the working directory for a model. */
  setWorkingDir: (dir: string, modelName: string): Promise<boolean> =>
    ipcRenderer.invoke('axle:setWorkingDir', dir, modelName),

  /**
   * Return the list of configured remote servers, extracted from the 'ssh'
   * and 'scp' skills in .skill.config. Used by the folder-selection dialog's
   * 'remote' tab to populate the server drop-down.
   */
  getRemoteServers: (): Promise<RemoteServer[]> =>
    ipcRenderer.invoke('axle:getRemoteServers'),

  /**
   * Read the FULL `.skill.config` document (every skill entry and all of its
   * config items). Used by the Skill Configuration dialog
   * (src/skillConfig.ts) to populate its four tabs.
   */
  getSkillConfigs: (): Promise<FullSkillConfig> =>
    ipcRenderer.invoke('axle:getSkillConfigs'),

  /**
   * Persist the FULL `.skill.config` document, overwriting the file. The
   * dialog sends the whole document in one call so the on-disk shape stays
   * complete and consistent. Resolves { ok: true } on success or
   * { ok: false, error } when the write fails.
   */
  saveSkillConfigs: (config: FullSkillConfig): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:saveSkillConfigs', config),

  /**
   * Subscribe to broadcasts pushed from the main process. Each payload
   * includes modelName so the renderer can route it to the correct tab.
   */
  onBroadcast: (callback: (data: AxleBroadcast) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, data: AxleBroadcast) => callback(data);
    ipcRenderer.on('axle:broadcast', listener);
    return () => ipcRenderer.removeListener('axle:broadcast', listener);
  },

  /**
   * Absolute path of the application's current log file. It is produced by
   * src/core/logger.ts (the `logger` singleton): <cwd>/.logs/YYYY-MM-DD-axle.log
   */
  getLogPath: (): Promise<string> => ipcRenderer.invoke('axle:getLogPath'),

  /**
   * Start (or restart) tailing the application log in the MAIN process.
   * The whole file is emitted first, then every appended chunk is pushed to
   * the renderer through onLogData. Resolves with the followed file path.
   */
  startLogTail: (): Promise<string> => ipcRenderer.invoke('axle:startLogTail'),

  /** Stop tailing the application log and release the file watcher. */
  stopLogTail: (): Promise<boolean> => ipcRenderer.invoke('axle:stopLogTail'),

  /**
   * Subscribe to live log-stream events pushed from the main process.
   * Mirrors onBroadcast: returns an unsubscribe function.
   */
  onLogData: (
    callback: (data: { type: 'data' | 'error' | 'truncate'; data: string }) => void
  ): (() => void) => {
    const listener = (
      _event: IpcRendererEvent,
      data: { type: 'data' | 'error' | 'truncate'; data: string }
    ) => callback(data);
    ipcRenderer.on('axle:logData', listener);
    return () => ipcRenderer.removeListener('axle:logData', listener);
  },

  /**
   * Ask the main process to WATCH a LOCAL directory for filesystem changes
   * (add/remove/rename). Used by the right-side dock's 'Files' tab so it can
   * refresh a listing when the OS reports a change. The watcher observes a
   * single, non-recursive directory: the tab adds one when a folder row is
   * expanded and removes it when the folder is collapsed. Remote (ssh://)
   * paths are ignored by the main process. Resolves true when a watcher is in
   * place (or already existed).
   */
  watchDir: (dir: string): Promise<boolean> => ipcRenderer.invoke('axle:watchDir', dir),

  /**
   * Stop watching a LOCAL directory. Called when a folder row is collapsed (for
   * that folder and every expanded descendant) so no watcher is left running.
   */
  unwatchDir: (dir: string): Promise<boolean> => ipcRenderer.invoke('axle:unwatchDir', dir),

  /**
   * Stop watching EVERY directory. Called when the 'Files' tab is disposed or
   * its working directory changes, releasing all watchers at once.
   */
  unwatchAll: (): Promise<boolean> => ipcRenderer.invoke('axle:unwatchAll'),

  /**
   * Subscribe to filesystem-change events pushed from the main process. Each
   * payload carries the directory (`dir`) that changed, so the tab can re-list
   * just that directory. Mirrors onBroadcast/onLogData: returns an unsubscribe
   * function.
   */
  onFsChanged: (callback: (data: { dir: string }) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, data: { dir: string }) => callback(data);
    ipcRenderer.on('axle:fsChanged', listener);
    return () => ipcRenderer.removeListener('axle:fsChanged', listener);
  },

  /**
   * Ask the MAIN process whether a file may be opened in the 'Files' tab's
   * 'Edit' dialog. The renderer cannot perform this check itself: the shared
   * helpers in src/common/common.ts import fs, so they only run in main.
   *
   * A file is editable only when its extension is whitelisted AND its leading
   * bytes look like text; binary files and remote (ssh://) paths are refused.
   * Resolves with the verdict and, when refused, a short reason to display.
   */
  canEditFile: (
    filePath: string,
    modelName?: string
  ): Promise<{ editable: boolean; reason: string }> =>
    ipcRenderer.invoke('axle:canEditFile', filePath, modelName),

  /**
   * Read a file as RAW text for the 'Edit' dialog. Unlike the read skills this
   * applies NO markdown code fence and NO CSV table rendering, so the text is
   * safe to load straight into an editable buffer.
   * Resolves { ok: true, content } or { ok: false, error }.
   */
  readFileRaw: (
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; content?: string; error?: string }> =>
    ipcRenderer.invoke('axle:readFileRaw', filePath, modelName),

  /**
   * Persist text edited in the 'Edit' dialog. The write happens in main
   * because the renderer is sandboxed; the 'Files' tab's directory watcher
   * then refreshes the listing automatically.
   * Resolves { ok: true } or { ok: false, error }.
   */
  writeFileRaw: (
    filePath: string,
    content: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:writeFileRaw', filePath, content, modelName),

  /**
   * Ask the MAIN process whether a file may be shown by the 'Files' tab's
   * 'View' menu item. Like canEditFile the verdict must be computed in main,
   * because the image whitelist (IMAGE_EXTENSION_MIME_MAP in
   * src/common/common.ts) lives in a module that imports fs. Only the file's
   * extension is inspected, so the answer is available for LOCAL files and
   * remote (ssh://) paths alike, without opening an SSH connection.
   * Resolves with the verdict and, when refused, a short reason to display.
   */
  canViewFile: (
    filePath: string,
    modelName?: string
  ): Promise<{ viewable: boolean; kind: '' | 'text' | 'image'; reason: string }> =>
    ipcRenderer.invoke('axle:canViewFile', filePath, modelName),

  /**
   * Read an image file for the 'View' dialog and return its bytes as base64
   * together with the MIME type, so the renderer can build a data: URI. LOCAL
   * files are read from disk; ssh:// paths are fetched over the cached SFTP
   * session. Non-image extensions are refused by main.
   * Resolves { ok: true, base64, mimeType } or { ok: false, error }.
   */
  readImageFile: (
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; base64?: string; mimeType?: string; error?: string }> =>
    ipcRenderer.invoke('axle:readImageFile', filePath, modelName),

  /**
   * Search the directory that holds `basePath` for files whose NAME matches
   * `query`, so the view-space path box can offer live file suggestions.
   *
   * `query` is used VERBATIM. A bare word such as 'abc' is a SUBSTRING match,
   * so '1111abc11111.ts' is found too; when the query already looks like a
   * regular expression it is compiled exactly as typed, with no conversion and
   * no escaping. The search is recursive and reports regular files only.
   *
   * LOCAL directories are searched with the shared find helpers
   * (src/common/find.ts). ssh:// paths run the remote OS' own bash find over
   * the cached SSH connection, because those helpers only ever look at the
   * local file system.
   * Resolves { ok: true, paths } or { ok: false, error }.
   */
  findFiles: (
    basePath: string,
    query: string,
    modelName?: string
  ): Promise<{ ok: boolean; paths?: string[]; error?: string }> =>
    ipcRenderer.invoke('axle:findFiles', basePath, query, modelName),

  /**
   * Create an EMPTY file at `filePath` for the 'Files' tab's New File action.
   * An existing file is never truncated. LOCAL paths are created with fs;
   * ssh:// paths are created over the CACHED SFTP session.
   * Resolves { ok: true } or { ok: false, error }.
   */
  createFile: (
    filePath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:createFile', filePath, modelName),

  /**
   * Create a single folder at `dirPath` for the 'Files' tab's New Folder
   * action. Creation is NOT recursive, so an existing folder is reported as an
   * error instead of being silently accepted. ssh:// paths go over the CACHED
   * SFTP session.
   * Resolves { ok: true } or { ok: false, error }.
   */
  createFolder: (
    dirPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:createFolder', dirPath, modelName),

  /**
   * Copy a FILE to `destPath` for the 'Files' tab's Copy File action. Folders
   * are refused, an existing destination is never overwritten, and both paths
   * must live in the same world (local -> local, or remote -> remote on the
   * same server). Remote copies ride the CACHED SFTP session.
   * Resolves { ok: true } or { ok: false, error }.
   */
  copyFile: (
    srcPath: string,
    destPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:copyFile', srcPath, destPath, modelName),

  /**
   * Copy a file OR a folder, recursively, for the 'Files' tab's Paste action.
   * Unlike copyFile this accepts folders and EVERY world combination: local ->
   * local, remote -> remote on the same server, local -> remote and remote ->
   * local. An existing destination is never overwritten: the entry is stored
   * under the next free name ('name copy', 'name copy 2', ...) and the final
   * path is reported back in `path` (ssh:// prefixed when remote).
   * Resolves { ok: true, path } or { ok: false, error }.
   */
  copyEntry: (
    srcPath: string,
    destPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; path?: string }> =>
    ipcRenderer.invoke('axle:copyEntry', srcPath, destPath, modelName),

  /**
   * Local files currently on the OPERATING SYSTEM clipboard, so the Files tab's
   * Paste can copy entries that were copied in another application. Remote
   * (ssh://) paths have no OS form and are never reported.
   * Resolves { ok, files } (files is empty when the clipboard holds no files).
   */
  getClipboardFiles: (): Promise<{ ok: boolean; files: string[]; error?: string }> =>
    ipcRenderer.invoke('axle:getClipboardFiles'),

  /**
   * Put LOCAL files on the OPERATING SYSTEM clipboard so the Files tab's Copy can
   * be pasted in Explorer/Finder and survives an app restart. Remote paths are
   * refused by the main process.
   * Resolves { ok } or { ok: false, error }.
   */
  setClipboardFiles: (paths: string[]): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:setClipboardFiles', paths),

  /**
   * Delete a file, or a folder together with everything inside it, for the
   * 'Files' tab's Delete action. LOCAL paths use fs; ssh:// paths are removed
   * over the CACHED SFTP session, depth-first.
   * Resolves { ok: true } or { ok: false, error }.
   */
  deleteEntry: (
    targetPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke('axle:deleteEntry', targetPath, modelName),

  /**
   * MOVE a file or a folder INTO a destination DIRECTORY, for the 'Files' tab's
   * drag-and-drop. The entry keeps its OWN name, so a drop onto a folder never
   * renames anything; dropping an entry back where it came from is a successful
   * no-op.
   *
   * Both paths must live in the same world (local -> local, or remote -> remote
   * on the same server); LOCAL moves use fs.rename and ssh:// moves rename over
   * the CACHED SFTP session. An existing destination name is refused, never
   * overwritten, and the resulting path is reported back in `path` (ssh://
   * prefixed when remote).
   * Resolves { ok: true, path } or { ok: false, error }.
   */
  moveEntry: (
    srcPath: string,
    destDirPath: string,
    modelName?: string
  ): Promise<{ ok: boolean; error?: string; path?: string }> =>
    ipcRenderer.invoke('axle:moveEntry', srcPath, destDirPath, modelName),

  // ---- Embedded command line -------------------------------------------------
  //
  // The command line in the view space runs through the MAIN process
  // (src/cmdSession.ts), because this renderer is sandboxed and cannot spawn a
  // process. A session is opened once when the cmd view is shown and released
  // when it is left; every command is one spawn with PIPES (no node-pty), so
  // nothing native has to be installed or rebuilt. See src/cmdPane.ts for the
  // xterm.js frontend and src/cmdSession.ts for the built-ins (`cd`, `export`,
  // `clear`) that replace the shell state a pipe does not carry.

  /**
   * Open a command session in `cwd` (the active model's working directory).
   *
   * Only LOCAL directories are accepted: a remote ssh:// working directory has
   * no local process to start, and the call resolves { ok: false, error } with a
   * message the pane prints. `sessionId` is what every later call refers to.
   */
  cmdStart: (cwd?: string, modelName?: string): Promise<CmdStartResult> =>
    ipcRenderer.invoke('axle:cmdStart', cwd, modelName),

  /**
   * Submit one command line, or - with `appendInput` - write `line` to the
   * stdin of the command that is currently running (an empty string is Enter).
   * Output arrives through onCmdData; this call only reports whether the line
   * was accepted.
   */
  cmdRun: (sessionId: string, line: string, appendInput?: boolean): Promise<CmdRunResult> =>
    ipcRenderer.invoke('axle:cmdRun', sessionId, line, appendInput),

  /**
   * Interrupt the running command (Ctrl+C): SIGINT to its process group, so the
   * whole build tree stops, not only the shell's direct child.
   */
  cmdInterrupt: (sessionId: string): Promise<CmdRunResult> =>
    ipcRenderer.invoke('axle:cmdInterrupt', sessionId),

  /**
   * Tab-complete the word at `cursor` in `line`.
   *
   * The reply names the exact range (start/end) to replace and the candidate
   * words that fit it; a candidate ending in '/' is a directory the caller
   * keeps completing inside. Completion happens in the main process because
   * only it can read PATH and the remote host.
   */
  cmdComplete: (
    sessionId: string,
    line: string,
    cursor?: number
  ): Promise<CmdCompleteResult> =>
    ipcRenderer.invoke('axle:cmdComplete', sessionId, line, cursor),

  /** End a command session, killing whatever it is running. */
  cmdStop: (sessionId: string): Promise<boolean> => ipcRenderer.invoke('axle:cmdStop', sessionId),

  /**
   * Subscribe to command-line events pushed from the main process: output
   * chunks ('data'), command completion ('exit'), a `cd` ('cwd'), a `clear`,
   * and spawn failures ('error'). Mirrors onBroadcast / onLogData: returns an
   * unsubscribe function, and every event carries the sessionId so several
   * panes can share the channel.
   */
  onCmdData: (callback: (event: CmdDataEvent) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, data: CmdDataEvent) => callback(data);
    ipcRenderer.on('axle:cmdData', listener);
    return () => ipcRenderer.removeListener('axle:cmdData', listener);
  },
};

export type AxleApi = typeof axleApi;

contextBridge.exposeInMainWorld('axle', axleApi);
