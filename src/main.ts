// The embedded command line: this module owns the spawned processes and
// streams their output to the renderer (see src/cmdSession.ts for why the
// session runs on pipes instead of a pty).
import { CmdSessionManager } from './cmdSession';
import type { CmdDataEvent } from './common/cmd';
import { app, BrowserWindow, Menu, ipcMain, dialog, clipboard, ClipboardItem, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { AxleAgent } from './core/agent';
import { QueuedConduit, Protocol } from './core/conduit';
import { LlmConfig, ModelConfig, getFullSkillConfig, saveFullSkillConfig } from './core/config';
import { logger } from './core/logger';
import { Tail } from './core/tail';
import { getRemoteServers, resolveSkillConfig } from './core/executor';
import { parsePath } from './core/config';
import { buildSshCacheKey, buildSshConnectConfig, getSshConn, sshExec, SshTarget } from './core/remote';
// The GNU find port used by the finder/file-grep skills. The view-space path
// box searches LOCAL directories through it, so a bare word is a substring
// match ('abc' finds '1111abc11111.ts') and a regular expression is compiled
// exactly as the user typed it.
import { findFiles, matchesNamePattern } from './common/find';
// The .gitignore engine behind that search: generated output (node_modules/,
// dist/, .webpack/ ...) is excluded so the box only offers real project files.
import { createContentGitIgnoreFilter, createGitIgnoreFilter } from './common/gitignore';
import { execFile } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import {
  CODE_EXTENSION_LANGUAGE_MAP,
  IMAGE_EXTENSION_MIME_MAP,
  PURE_TEXT_EXTENSION_MIME_MAP,
  TEXT_EXTENSION_MIME_MAP,
  getSftp,
  isProbablyTextBuffer,
  isProbablyTextFile,
  sftpReadFileBuffer,
  sftpWriteFile,
  remoteFileExists
} from './common/common';
// Message ids live in a dependency-free module so the RENDERER can mint ids
// with the very same implementation.
import { generateMessageId } from './common/id';
import { TokenUsageSnapshot, emptyTokenUsage } from './common/token';

// Webpack entry points (defined by electron-forge's webpack plugin)
declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

// ---------------------------------------------------------------------------
// Application icon
// ---------------------------------------------------------------------------
//
// resources/app-icon.svg is the single source of truth for the app icon, but
// Electron cannot consume an SVG at runtime. `scripts/make-icons.js` rasterises
// it to resources/app-icon.png (512x512) and to the platform assets that are
// embedded at PACKAGE time (build/app-icon.ico for Windows executables and
// build/app-icon.icns for the macOS bundle, wired through forge.config.ts
// `packagerConfig.icon`).
//
// This helper resolves the PNG that the running app uses for the WINDOW icon
// and, on macOS, the Dock icon. Three layouts must be covered:
//   - dev (`npm start`): __dirname is .webpack/main, so the PNG is two levels
//     up in the project's resources/ folder;
//   - packaged: extraResource in forge.config.ts copies resources/app-icon.png
//     next to app.asar, i.e. process.resourcesPath/app-icon.png;
//   - npm-installed package (bin/open-axle.js): the package root is also two
//     levels above .webpack/main, so the dev branch happens to resolve. It is
//     kept as the fallback, but AXLE_ICON_PATH takes precedence so a
//     verification run (or a relocated payload) can point at the PNG directly
//     instead of relying on that depth assumption.
function getAppIconPath(): string {
  const envIconPath = process.env.AXLE_ICON_PATH;
  if (envIconPath && envIconPath.trim() !== '') {
    return path.resolve(envIconPath.trim());
  }
  return app.isPackaged
    ? path.join(process.resourcesPath, 'app-icon.png')
    : path.join(__dirname, '..', '..', 'resources', 'app-icon.png');
}

// Windows groups taskbar buttons per AppUserModelID. Without an explicit id the
// window is grouped under electron.exe and shows Electron's icon instead of the
// app icon, even though the executable itself carries the icon.
if (process.platform === 'win32') {
  app.setAppUserModelId('Open-Axle');
}

// Module-scoped references so the window/agents are not garbage-collected.
let win: BrowserWindow | null = null;

// ---- Filesystem change watchers (right-dock 'Files' tab) ----
//
// The renderer cannot touch the filesystem, so directory watching happens
// HERE, in the main process. Each watcher observes exactly ONE directory
// (non-recursive), so only the current working directory and the currently
// EXPANDED sub-directories are observed. A Map keyed by the resolved absolute
// path dedupes watchers; `origDir` preserves the exact string the renderer used
// so the change event carries a key the renderer can look up again.
interface DirWatch {
  watcher: fs.FSWatcher;
  timer: NodeJS.Timeout | null;
  webContents: Electron.WebContents;
  origDir: string;
}
const dirWatchers = new Map<string, DirWatch>();

/** Close and forget every directory watcher (window close / app quit). */
function stopAllDirWatchers(): void {
  for (const entry of dirWatchers.values()) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    try { entry.watcher.close(); } catch { /* already gone */ }
  }
  dirWatchers.clear();
}

// One agent per configured LLM model. The key is the model name from .llm.config.
const agents = new Map<string, AxleAgent>();

/**
 * Hand a URL to the operating system's default browser.
 *
 * Only http(s) URLs are accepted: a chat message can carry any href (file:,
 * javascript:, a custom scheme), and passing that to shell.openExternal would
 * launch an arbitrary URL handler. The boolean reports whether the URL was
 * accepted and handed to the OS.
 */
function openExternalUrl(rawUrl: string): boolean {
  let target: URL;
  try {
    target = new URL(String(rawUrl ?? '').trim());
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return false;
  }
  shell.openExternal(target.toString()).catch((error: unknown) => {
    console.error('[axle] Failed to open the external URL:', error);
  });
  return true;
}

/** Compare two URLs ignoring the query string and the fragment. */
function samePage(a: string, b: string): boolean {
  const trim = (value: string): string => value.split('#')[0].split('?')[0];
  return trim(a) === trim(b);
}

function createWindow(): void {
  // ---- Custom window chrome ----
  // The OS title bar and the application menu are both removed, so the window
  // is a plain content frame drawn entirely by the app. A window without a
  // title bar can only be MOVED through a declared drag region, which is why
  // the tab-bar rules at the end of src/styles.css mark the header strips as
  // draggable and opt every interactive child back out.
  //
  // 'hidden' drops the native title bar on every platform while KEEPING the
  // window controls: on Windows and Linux they are painted by the Window
  // Controls Overlay (titleBarOverlay, tinted to match the tab bar), and on
  // macOS 'hiddenInset' keeps its traffic lights inset over our own header.
  // Nothing has to be reimplemented, and double-click-to-maximize still works.
  //
  // autoHideMenuBar is the belt to the menu removal's braces (see the
  // setApplicationMenu call in whenReady): if a menu is ever set again, the
  // bar stays hidden unless the user holds Alt.
  const chrome: Electron.BrowserWindowConstructorOptions = {
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'hidden',
  };
  if (process.platform !== 'darwin') {
    // Height matches the model tab bar so the overlay buttons sit level with
    // the tabs; the colour matches the bar's #252526 background.
    chrome.titleBarOverlay = { color: '#252526', symbolColor: '#cccccc', height: 38 };
  }

  win = new BrowserWindow({
    width: 1000,
    height: 720,
    title: 'Open Axle',
    ...chrome,
    autoHideMenuBar: true,
    // Runtime window icon (taskbar + title bar on Windows, window icon on
    // Linux). On macOS the Dock icon is set separately in whenReady().
    icon: getAppIconPath(),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      // Enable the <webview> tag so the Files tab can render an HTML file in an
      // embedded Chromium view (see src/htmlPreview.ts).
      webviewTag: true,
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
    },
  });

  // ---- External links open in the system browser ----
  //
  // A link inside a chat message must never replace the app UI. Two paths can
  // navigate the window: `target="_blank"` / window.open (setWindowOpenHandler)
  // and a plain same-window navigation (will-navigate). Both are intercepted
  // here: http/https go to the OS default browser, everything else is dropped,
  // and the app's own entry URL is the ONLY navigation allowed to proceed.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!samePage(url, MAIN_WINDOW_WEBPACK_ENTRY)) {
      openExternalUrl(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (samePage(url, MAIN_WINDOW_WEBPACK_ENTRY)) {
      return;
    }
    event.preventDefault();
    openExternalUrl(url);
  });

  // The chrome differs per platform - traffic lights on macOS, an overlay on
  // Windows/Linux - so the renderer is told which one to lay out for. The class
  // lands on <html>, and the platform-specific insets in src/styles.css key off
  // it; without it a header would reserve space for controls that are not there
  // (or fail to reserve space for controls that are).
  win.webContents.on('did-finish-load', () => {
    const platformClass = 'platform-' + process.platform;
    win?.webContents
      .executeJavaScript(
        'document.documentElement.classList.add(' + JSON.stringify(platformClass) + ')'
      )
      .catch(() => {
        /* a reloaded page simply gets the class again on the next load */
      });
  });

  win.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);

  // Default the window to maximized (max size) on startup.
  win.maximize();

  win.on('closed', () => {
    // Release every filesystem watcher the 'Files' tab opened.
    stopAllDirWatchers();
    win = null;
  });
}

/**
 * Build a single AxleAgent for a model. Each agent gets its OWN QueuedConduit
 * whose subscriber tags every broadcast with this model's name, so the
 * renderer can route responses to the correct tab.
 */
function createAgentFor(model: ModelConfig): AxleAgent {
  const c = new QueuedConduit();
  c.subscribe(async (data: Protocol): Promise<void> => {
    // This closure knows THIS agent's model name; stamp it on every message.
    win?.webContents.send('axle:broadcast', { ...data, modelName: model.name });
  });
  c.start();

  return new AxleAgent(
    model,
    c,
  );
}

/**
 * Drop the agent bound to `model.name` (if one exists) and build a fresh one
 * from the supplied configuration. The old agent is cleared first so its
 * session is flushed and its conversation history is reset before the new
 * instance takes over.
 */
function replaceAgent(model: ModelConfig): void {
  const existing = agents.get(model.name);
  if (existing) {
    try {
      existing.clear();
    } catch (error) {
      console.error('[axle] Failed to clear the agent for', model.name, error);
    }
    agents.delete(model.name);
  }
  agents.set(model.name, createAgentFor(model));
}

/**
 * Initialize one AxleAgent per ACTIVE model configured in .llm.config.
 * Inactive (closed) models are skipped. If no active models exist, no agents
 * are created and the renderer shows the config page.
 */
function initAgents(): void {
  try {
    const llmConfig = new LlmConfig();
    for (const model of llmConfig.getActiveModels()) {
      agents.set(model.name, createAgentFor(model));
    }
  } catch (error) {
    logger.log(`Failed to initilize agents ${error}`)
    console.error('[axle] Failed to initialize agents:', error);
  }
}

/**
 * Register IPC handlers that delegate to the appropriate agent.
 */

// ---- Remote file editing (ssh:// paths) ----
//
// Files on an SSH host cannot be reached with the local fs helpers, so they are
// read and written over SFTP. The sessions below ride on the SAME cached SSH
// connection the directory listing uses (src/core/remote.ts: getSshConn +
// buildSshConnectConfig), and the session itself is cached per target, so
// repeated edits do not pay for a new handshake.

/** Open SFTP sessions, keyed by the SSH cache key of their target. */
const remoteSftpCache = new Map<string, any>();

/**
 * ---- Remote quicksearch listing cache ----
 *
 * A remote directory is listed ONCE per app session. The round trip that runs
 * `git ls-files` over a work tree - or, outside a repository, the `find` walk
 * plus the .gitignore of every immediate secondary repository - is the
 * expensive part of a remote search, and it does not change while the box is
 * being typed into. The parsed listing is therefore kept here, keyed by the
 * SSH target cache key AND the requested directory, so several tabs on one
 * host share it and a secondary repository searched on its own is listed once
 * as well.
 */
interface RemoteListing {
  /** Absolute path of the search root, from `pwd -P`. */
  rootAbs: string;
  /** The directory did not exist or could not be entered. */
  missing: boolean;
  /** The listing came from `git ls-files` (ignore rules already applied). */
  gitMode: boolean;
  /** `git ls-files` output, relative to rootAbs. */
  gitEntries: string[];
  /** Collected .gitignore texts (root + immediate secondary repositories). */
  ignoreSources: { dir: string; content: string }[];
  /** Plain `find` output, relative paths beginning with './'. */
  findEntries: string[];
}

/** NUL-delimited record markers of the remote listing command. */
const MARK_ROOT = 'AXLE_ROOT';
const MARK_GIT = 'AXLE_GIT';
const MARK_IGNORE = 'AXLE_IGNORE';
const MARK_SUB_IGNORE = 'AXLE_SUB_IGNORE';
const MARK_FILES = 'AXLE_FILES';
const MARK_MISSING = 'AXLE_MISSING';

/** Join a posix directory and a relative path with exactly one '/'. */
const joinPosix = (base: string, rel: string): string => {
  const left = base.replace(/\/+$/, '');
  const right = rel.replace(/^\.\//, '').replace(/^\/+/, '');
  if (!left) {
    return '/' + right;
  }
  if (!right) {
    return left;
  }
  return left + '/' + right;
};

/** Parse the NUL-delimited token stream produced by the remote listing command. */
function parseRemoteListing(stdout: string): RemoteListing {
  const tokens = stdout.split('\0');
  const listing: RemoteListing = {
    rootAbs: '',
    missing: false,
    gitMode: false,
    gitEntries: [],
    ignoreSources: [],
    findEntries: [],
  };

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === MARK_MISSING) {
      listing.missing = true;
      break;
    }
    if (token === MARK_ROOT) {
      listing.rootAbs = tokens[index + 1] || '';
      index += 2;
      continue;
    }
    if (token === MARK_GIT) {
      listing.gitMode = true;
      for (let i = index + 1; i < tokens.length; i++) {
        if (tokens[i]) {
          listing.gitEntries.push(tokens[i]);
        }
      }
      break;
    }
    if (token === MARK_IGNORE) {
      const content = tokens[index + 1] || '';
      if (content) {
        listing.ignoreSources.push({ dir: listing.rootAbs, content: content });
      }
      index += 2;
      continue;
    }
    if (token === MARK_SUB_IGNORE) {
      const sub = tokens[index + 1] || '';
      const content = tokens[index + 2] || '';
      if (sub && content) {
        listing.ignoreSources.push({ dir: joinPosix(listing.rootAbs, sub), content: content });
      }
      index += 3;
      continue;
    }
    if (token === MARK_FILES) {
      for (let i = index + 1; i < tokens.length; i++) {
        if (tokens[i]) {
          listing.findEntries.push(tokens[i]);
        }
      }
      break;
    }
    index++;
  }
  return listing;
}

/** Listings already fetched in this app session, keyed by SSH target + directory. */
const remoteListingCache = new Map<string, RemoteListing>();

/**
 * Requests still in flight, keyed like the cache. Typing a query fires one
 * search per keystroke; without this the first stroke would open a channel and
 * the next few would open more instead of waiting for the one already running.
 */
const remoteListingInFlight = new Map<string, Promise<RemoteListing>>();

/**
 * Fetch one remote listing and remember it.
 *
 * A missing directory is NOT cached (it may be created later), and a failed
 * SSH call rejects to the caller so the same error is reported as before
 * instead of being remembered as an empty listing.
 */
function fetchRemoteListing(
  key: string,
  target: SshTarget,
  command: string
): Promise<RemoteListing> {
  const pending = sshExec(target, command).then(parseRemoteListing);
  pending
    .then(
      (listing) => {
        if (!listing.missing && listing.rootAbs) {
          remoteListingCache.set(key, listing);
        }
      },
      (): undefined => undefined
    )
    .then(() => {
      if (remoteListingInFlight.get(key) === pending) {
        remoteListingInFlight.delete(key);
      }
    });
  remoteListingInFlight.set(key, pending);
  return pending;
}

/**
 * Drop every cached remote listing. Called after a remote file mutation so the
 * next search sees the new tree instead of a stale one.
 */
function clearRemoteListingCache(): void {
  remoteListingCache.clear();
}

/** Bytes inspected when sniffing a REMOTE file to decide whether it is text. */
const REMOTE_SNIFF_BYTES = 8192;

/**
 * Resolve a remote server name to an SSH target descriptor, using the AGENT's
 * cached skill config (the 'ssh' skill entry, falling back to 'scp') - the same
 * lookup the axle:listRemoteDir handler performs.
 */
function resolveRemoteTarget(
  serverName: string | null,
  modelName?: string
): { target?: SshTarget; key?: string; error?: string } {
  if (!serverName) {
    return { error: 'No server name'};
  }
  const skillConfig = resolveAgent(modelName)?.getFullSkillConfig();
  let cfg = skillConfig ? resolveSkillConfig(skillConfig, 'ssh', serverName) : null;
  if (!cfg || Object.keys(cfg).length === 0) {
    cfg = skillConfig ? resolveSkillConfig(skillConfig, 'scp', serverName) : null;
  }
  if (!cfg || Object.keys(cfg).length === 0) {
    return { error: `Unknown remote server: ${serverName}` };
  }

  const host = cfg.host || '';
  if (!host) {
    return { error: `No host configured for server: ${serverName}` };
  }

  const target: SshTarget = {
    host,
    port: cfg.port || '22',
    user: cfg.user_name || '',
    authType: cfg.auth_type || 'password',
    keyFile: cfg.key_file || '',
    password: cfg.pass || ''
  };

  return { target, key: buildSshCacheKey(target) };
}

/**
 * Return a live SFTP session for the target, opening one over the cached SSH
 * connection when none is cached. The caller must NOT close the session: it is
 * reused by later calls and evicted automatically when the transport dies.
 */
async function getRemoteSftp(target: SshTarget, key: string): Promise<any> {
  const cached = remoteSftpCache.get(key);
  if (cached) return cached;

  const client = await getSshConn(key, buildSshConnectConfig(target));
  const sftp = await getSftp(client);
  remoteSftpCache.set(key, sftp);

  // Forget the session as soon as the transport goes away so the NEXT call
  // rebuilds it instead of failing on a dead channel.
  const forget = (): void => {
    if (remoteSftpCache.get(key) === sftp) remoteSftpCache.delete(key);
  };
  try {
    sftp.on('close', forget);
    sftp.on('end', forget);
    sftp.on('error', forget);
  } catch {
    // Not every sftp wrapper exposes all events; a failed call still evicts.
  }

  return sftp;
}

/** Forget a cached SFTP session (used when a call fails mid-flight). */
function dropRemoteSftp(key: string): void {
  remoteSftpCache.delete(key);
}

/**
 * Read only the FIRST `bytes` of a remote file, for the text/binary sniff.
 * Streaming with an explicit end offset keeps the check cheap even for a large
 * file: nothing beyond the requested range is transferred.
 */
function sftpReadHead(sftp: any, remotePath: string, bytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let done = false;
    const settle = (fn: () => void): void => {
      if (done) return;
      done = true;
      fn();
    };

    let stream: any;
    try {
      // `end` is INCLUSIVE in ssh2's read stream, hence bytes - 1.
      stream = sftp.createReadStream(remotePath, { start: 0, end: Math.max(0, bytes - 1) });
    } catch (error) {
      reject(error);
      return;
    }

    stream.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    stream.on('error', (error: Error) => settle(() => reject(error)));
    stream.on('end', () => settle(() => resolve(Buffer.concat(chunks))));
    stream.on('close', () => settle(() => resolve(Buffer.concat(chunks))));
  });
}

/**
 * Build the absolute URL used to list the models a provider exposes.
 *
 * The base URL is accepted in every shape users actually paste: with or
 * without a trailing slash, and with or without the trailing `/v1` (which is
 * what the 'Base URL' field asks for). Both forms resolve to
 * `<base>/v1/models`, the OpenAI-compatible endpoint.
 */
function buildModelsUrl(baseUrl: string): string {
  let url = String(baseUrl ?? '').trim();
  // Drop every trailing slash.
  url = url.replace(/\/+$/, '');
  if (!url) return '';
  // Append /v1 only when the base URL does not already carry an API version.
  if (!/\/v\d+$/.test(url)) {
    url += '/v1';
  }
  return url + '/models';
}

/**
 * Minimal HTTP(S) GET that resolves with the response body as text. Used by
 * the 'list models' handler: the renderer is sandboxed, so it cannot call a
 * provider URL itself. A non-2xx status or a broken request resolves with
 * ok=false and a short, user-displayable error (no exception is thrown).
 */
function httpGetText(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<{ ok: boolean; status: number; body: string; error?: string }> {
  return new Promise((resolve) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      resolve({ ok: false, status: 0, body: '', error: 'Invalid URL: ' + url });
      return;
    }

    const transport = target.protocol === 'http:' ? http : https;
    let settled = false;
    const settle = (result: { ok: boolean; status: number; body: string; error?: string }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = transport.request(target, { method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          settle({ ok: true, status, body });
        } else {
          settle({ ok: false, status, body, error: 'HTTP ' + status });
        }
      });
      res.on('error', (error: Error) => {
        settle({ ok: false, status: 0, body: '', error: String(error) });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy();
      settle({ ok: false, status: 0, body: '', error: 'The request timed out.' });
    });
    req.on('error', (error: Error) => {
      settle({ ok: false, status: 0, body: '', error: String(error) });
    });

    req.end();
  });
}

function registerIpc(): void {
  // ---- External links ----
  //
  // A link clicked in the chat window asks HERE to be opened, because the
  // renderer is sandboxed and cannot reach the operating system. The URL is
  // validated once more on this side of the IPC boundary: only http(s) is
  // handed to the OS, anything else is refused.
  ipcMain.handle('axle:openExternal', (_e, url: string): boolean => {
    return openExternalUrl(url);
  });

  // ---- Multi-model configuration ----

  ipcMain.handle('axle:getModels', (): ModelConfig[] => {
    try {
      const llmConfig = new LlmConfig();
      return llmConfig.getModels() ?? [];
    } catch {
      return [];
    }
  });

  ipcMain.handle('axle:addModel', (_e, rawModel: ModelConfig): ModelConfig[] => {
    try {
      const llmConfig = new LlmConfig();
      // Normalize: ensure the required fields are present.
      const model: ModelConfig = {
        name: String(rawModel.name ?? ''),
        url: String(rawModel.url ?? ''),
        key: String(rawModel.key ?? ''),
        model: String(rawModel.model ?? ''),
        skillsFolder: String(rawModel.skillsFolder ?? 'skills'),
        responses: Boolean(rawModel.responses ?? false),
      };

      if (!model.name || !model.url || !model.key || !model.model) {
        throw new Error('Incomplete model configuration.');
      }

      llmConfig.addModel(model);

      // Register an agent for a newly added ACTIVE model so its tab's controls
      // (Get Skills / Reload / Clear / Send) target the correct model instead
      // of falling back to another tab's agent. An agent that already exists
      // for this model name is cleared and replaced, so a re-saved
      // configuration takes effect immediately.
      const added = llmConfig.getModel(model.name) ?? model;
      if (added.active !== false) {
        replaceAgent(added);
      } else {
        const stale = agents.get(added.name);
        if (stale) {
          try {
            stale.clear();
          } catch (error) {
            console.error('[axle] Failed to clear the agent for', added.name, error);
          }
          agents.delete(added.name);
        }
      }

      return llmConfig.getModels() ?? [];
    } catch (error) {
      console.error('[axle] Failed to add model:', error);
      dialog.showErrorBox('Error', 'Unable to add the LLM \"' + (rawModel?.name ?? '') + '\". Check the configuration.');
      return new LlmConfig().getModels() ?? [];
    }
  });

  // Update an EXISTING model. The model NAME is the immutable key: it locates
  // the entry and is never changed here, so the renderer may only edit the
  // remaining settings (Base URL, Model, API Key, Skills folder, Responses).
  // The agent bound to this model is rebuilt when it exists, so a changed URL,
  // key or model name takes effect immediately without restarting the app.
  ipcMain.handle('axle:updateModel', (_e, modelName: string, patch: Partial<ModelConfig>): ModelConfig[] => {
    try {
      const llmConfig = new LlmConfig();
      const name = String(modelName ?? '').trim();
      if (!name) {
        throw new Error('Missing model name.');
      }

      const current = llmConfig.getModel(name);
      if (!current) {
        throw new Error('Unknown model: ' + name);
      }

      // Normalize the incoming patch; the name is deliberately excluded.
      const normalized: Partial<ModelConfig> = {};
      if (patch?.url !== undefined) normalized.url = String(patch.url).trim();
      if (patch?.key !== undefined) normalized.key = String(patch.key).trim();
      if (patch?.model !== undefined) normalized.model = String(patch.model).trim();
      if (patch?.skillsFolder !== undefined) {
        normalized.skillsFolder = String(patch.skillsFolder).trim() || 'skills';
      }
      if (patch?.responses !== undefined) normalized.responses = Boolean(patch.responses);

      // Required connection fields must stay non-empty after the edit.
      const nextUrl = normalized.url ?? current.url;
      const nextKey = normalized.key ?? current.key;
      const nextModel = normalized.model ?? current.model;
      if (!nextUrl || !nextKey || !nextModel) {
        throw new Error('Incomplete model configuration.');
      }

      const updated = llmConfig.updateModel(name, normalized);
      if (!updated) {
        throw new Error('Unable to update the model.');
      }

      // Rebuild this model's agent so the new settings are picked up. The
      // existing agent is cleared and removed before the replacement is
      // created, so its conversation starts fresh with the new config.
      if (updated.active !== false) {
        replaceAgent(updated);
      } else {
        const stale = agents.get(name);
        if (stale) {
          try {
            stale.clear();
          } catch (error) {
            console.error('[axle] Failed to clear the agent for', name, error);
          }
          agents.delete(name);
        }
      }

      return llmConfig.getModels() ?? [];
    } catch (error) {
      console.error('[axle] Failed to update model:', error);
      dialog.showErrorBox('Error', 'Unable to update the LLM \"' + (modelName ?? '') + '\". Check the configuration.');
      return new LlmConfig().getModels() ?? [];
    }
  });

  // List the models a provider exposes, so the 'Model' input can offer a
  // drop-down instead of forcing the user to type an exact model id.
  // Calls the OpenAI-compatible `<base>/v1/models` endpoint with the supplied
  // API key. Resolves { ok, models, error }: `models` is the sorted list of
  // ids from the response `data[].id` array; `error` is a short message meant
  // to be shown in the UI when ok is false.
  ipcMain.handle('axle:listModels', async (
    _e,
    baseUrl: string,
    apiKey: string
  ): Promise<{ ok: boolean; models: string[]; error?: string }> => {
    try {
      const url = buildModelsUrl(baseUrl);
      if (!url) {
        return { ok: false, models: [], error: 'Please enter a Base URL first.' };
      }

      const headers: Record<string, string> = { Accept: 'application/json' };
      const key = String(apiKey ?? '').trim();
      if (key) {
        headers.Authorization = 'Bearer ' + key;
      }

      const res = await httpGetText(url, headers, 15000);
      if (!res.ok) {
        return {
          ok: false,
          models: [],
          error: res.error ? (res.error + ' (' + url + ')') : ('Failed to reach ' + url),
        };
      }

      let parsed: any;
      try {
        parsed = JSON.parse(res.body);
      } catch {
        return { ok: false, models: [], error: 'The server did not return valid JSON.' };
      }

      // OpenAI-compatible shape: { data: [ { id: 'model-name' }, ... ] }.
      const list: any[] = Array.isArray(parsed?.data)
        ? parsed.data
        : (Array.isArray(parsed?.models) ? parsed.models : []);

      const models: string[] = [];
      for (const item of list) {
        const id = typeof item === 'string' ? item : (item?.id ?? item?.name);
        if (id && typeof id === 'string' && !models.includes(id)) {
          models.push(id);
        }
      }

      if (models.length === 0) {
        return { ok: false, models: [], error: 'The server returned no models.' };
      }

      models.sort((a, b) => a.localeCompare(b));
      return { ok: true, models };
    } catch (error) {
      console.error('[axle] Failed to list models:', error);
      return { ok: false, models: [], error: String(error) };
    }
  });

  // Return only the ACTIVE (open) models. Used by the renderer to build tabs.
  ipcMain.handle('axle:getActiveModels', (): ModelConfig[] => {
    try {
      return new LlmConfig().getActiveModels();
    } catch {
      return [];
    }
  });

  // Toggle a model's active (open) flag. On activate we lazily create the agent
  // if it is missing; on deactivate we remove the agent from the map.
  ipcMain.handle('axle:setModelActive', (_e, modelName: string, active: boolean): boolean => {
    try {
      const cfg = new LlmConfig();
      const ok = cfg.setActive(modelName, active);
      if (active) {
        if (!agents.has(modelName)) {
          const m = cfg.getModel(modelName);
          if (m) {
            agents.set(modelName, createAgentFor(m));
          }
        }
      } else {
        // Closing a model tab DROPS its agent, and with it every in-memory
        // turn that has not reached the store yet. clear() flushes the live
        // session first (writing its turns out as their own record) and then
        // resets the model, so closing a tab persists the conversation instead
        // of discarding it. It must run BEFORE the agent leaves the map, since
        // afterwards there is nothing left to flush.
        const closing = agents.get(modelName);
        if (closing) {
          closing.clear();
        }
        agents.delete(modelName);
      }
      return ok;
    } catch (error) {
      console.error('[axle] Failed to set model active:', error);
      return false;
    }
  });

  // ---- Per-tab chat / control IPC ----

  // `messageId` is generated by the RENDERER for every user message and echoed
  // through the agent, so the bubble the UI already drew and the messages the
  // agent emits for this turn share one id (rendered as data-message-id).
  ipcMain.handle('axle:talk', (_e, text: string, modelName?: string, attachments?: { format: string; content: string }[], prevRespId?: string, messageId?: string) => {
    const agent = resolveAgent(modelName);
    if (agent) {
      const id = typeof messageId === 'string' && messageId.trim() ? messageId.trim() : generateMessageId();
      agent.talk({ userinput: text, attachments }, typeof prevRespId === 'string' ? prevRespId.trim() : '', id);
    }
  });

  // Delete ONE request/response pair, addressed by the message id shown in the
  // chat log. The renderer has already removed the bubbles; this drops the
  // conversation state (local history for the completion API, the stored
  // response on the server for the responses API).
  ipcMain.handle('axle:deleteMessage', async (_e, messageId: string, modelName?: string): Promise<boolean> => {
    const agent = resolveAgent(modelName);
    if (!agent || typeof messageId !== 'string' || !messageId) {
      return false;
    }
    return await agent.deleteMessage(messageId);
  });

  // Token usage for the odometer tooltip: one snapshot per call, taken from the
  // agent bound to `modelName` (the active model). Everything the UI shows is
  // computed here so the renderer never has to reach into session internals:
  // the last turn, the latest conversation, the whole current session and the
  // running total since the model became active. A model with no agent yet
  // reports a zeroed snapshot instead of failing, so the tooltip can open
  // before the first message is sent.
  ipcMain.handle('axle:token-usage', (_e, modelName?: string): TokenUsageSnapshot => {
    const agent = resolveAgent(modelName);
    if (!agent) {
      return {
        lastTurn: emptyTokenUsage(),
        lastConversation: emptyTokenUsage(),
        sessionTotal: emptyTokenUsage(),
        modelTotal: emptyTokenUsage(),
        sessionId: '',
        sessionTurns: 0,
        conversationTurns: 0,
      };
    }
    return agent.tokenUsageSnapshot();
  });

  // Turn a renderer-supplied image file name into a SAFE bare file name for
  // the working directory: no directory part, none of the characters that are
  // illegal in file names, no control characters, no leading dots, and always
  // carrying an image extension (appended from the image mime type when the
  // supplied name has none or is not an image extension).
  const sanitizeImageFileName = (raw: string, fallbackExt: string): string => {
    let name = String(raw || '');
    // Drop any directory part (both separators) the renderer may have sent.
    name = name.split('/').join('');
    name = name.split('\\').join('');
    // Drop characters that are illegal in file names + control characters.
    name = name.replace(/[<>:"|?*]/g, '');
    name = name.replace(/[\u0000-\u001f]/g, '');
    // No leading dots (hidden / traversal names) and no surrounding blanks.
    name = name.replace(/^\.+/, '').trim();
    if (!name) name = 'image.' + fallbackExt;
    if (!/\.(png|jpe?g|gif|svg|webp|bmp|ico|tiff?|avif)$/i.test(name)) {
      name += '.' + fallbackExt;
    }
    return name;
  };

  // Save a model-returned image (given as an image data URL) into the agent's
  // current working directory under a name chosen by the user. The renderer is
  // sandboxed and cannot touch the filesystem, so the write happens here.
  // Remote (ssh://) working dirs are not supported and are reported back.
  // An EXPLICITLY named image must never overwrite an existing file: a name
  // clash makes the save fail (the renderer shows the error inline).
  ipcMain.handle('axle:saveImage', (_e, dataUrl: string, modelName?: string, requestedFileName?: string, targetDir?: string) => {
    try {
      if (!dataUrl || typeof dataUrl !== 'string') {
        return { ok: false, error: 'No image data provided' };
      }

      // The destination folder can be overridden by the caller (the folder
      // HIGHLIGHTED in the Files tab), so a save lands where the user pointed
      // instead of always in the agent's working directory. The override is
      // validated HERE because the renderer may name any path: a remote folder is
      // refused (image saving has no SFTP path yet) and a folder that no longer
      // exists is reported rather than silently falling back.
      const overrideDir = typeof targetDir === 'string' ? targetDir.trim() : '';
      let dir: string;
      if (overrideDir) {
        const overrideParsed = parsePath(overrideDir);
        if (overrideParsed.kind === 'remote') {
          return { ok: false, error: 'Saving images to a remote directory is not supported yet.' };
        }
        let overrideIsDir = false;
        try {
          overrideIsDir = fs.statSync(overrideParsed.path).isDirectory();
        } catch {
          overrideIsDir = false;
        }
        if (!overrideIsDir) {
          return { ok: false, error: 'The target folder no longer exists.' };
        }
        dir = overrideParsed.path;
      } else {
        // No override: keep using the agent's working directory.
        const workingDirStr = resolveAgent(modelName)?.getCwd() ?? process.cwd();
        const parsed = parsePath(workingDirStr);
        if (parsed.kind === 'remote') {
          return { ok: false, error: 'Saving images to a remote working directory is not supported yet.' };
        }
        dir = parsed.path;
      }

      // Two data-URL shapes are accepted here:
      //   1) `data:image/<type>;base64,<payload>` -- raster images (and any
      //      caller that already produced base64);
      //   2) `data:image/<type>[;<params>],<payload>` where the payload is
      //      percent-encoded / utf8 text. SVG is an XML *text* format, so the
      //      renderer sends it this way; a base64-only parser rejects it
      //      (the 'not a base64 string' error when saving SVG files).
      // As a last resort, raw SVG/XML markup (starting with '<') is accepted.
      // Every accepted form is normalised to base64 so the single decode path
      // below (Buffer.from(base64, 'base64')) keeps working unchanged.
      let mime: string;
      let base64: string;
      const base64Match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]*)$/.exec(dataUrl);
      if (base64Match) {
        mime = base64Match[1].toLowerCase();
        // Drop any whitespace/newlines (e.g. pretty-printed SVG base64).
        base64 = base64Match[2].replace(/\s+/g, '');
      } else {
        const textMatch = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[^,]*)?,([\s\S]*)$/.exec(dataUrl);
        let svgText: string;
        if (textMatch) {
          mime = textMatch[1].toLowerCase();
          const rawPayload = textMatch[2];
          try {
            svgText = decodeURIComponent(rawPayload);
          } catch {
            // Not percent-encoded: use the payload verbatim.
            svgText = rawPayload;
          }
        } else if (dataUrl.trim().startsWith('<')) {
          // Raw SVG/XML markup supplied directly.
          mime = 'image/svg+xml';
          svgText = dataUrl;
        } else {
          return { ok: false, error: 'Unsupported image format (expected an image data URL or SVG markup)' };
        }
        base64 = Buffer.from(svgText, 'utf8').toString('base64');
      }

      // Derive the file extension from the mime type.
      let ext = 'png';
      if (mime === 'image/png') ext = 'png';
      else if (mime === 'image/jpeg' || mime === 'image/jpg') ext = 'jpg';
      else if (mime === 'image/webp') ext = 'webp';
      else if (mime === 'image/gif') ext = 'gif';
      else if (mime === 'image/svg+xml') ext = 'svg';
      else ext = (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '') || 'png';

      // Use the name supplied by the renderer when there is one; otherwise
      // fall back to the original timestamped name (unchanged behavior).
      const requested = typeof requestedFileName === 'string' ? requestedFileName.trim() : '';
      let fileName: string;
      if (requested) {
        fileName = sanitizeImageFileName(requested, ext);
      } else {
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        fileName = `image-${stamp}.${ext}`;
      }
      const fullPath = path.join(dir, fileName);

      const bytes = Buffer.from(base64, 'base64');

      if (requested) {
        // The sanitized name must stay INSIDE the working directory.
        if (path.resolve(path.dirname(fullPath)) !== path.resolve(dir)) {
          return { ok: false, error: 'Invalid image file name.' };
        }

        // Refuse to overwrite: a case-insensitive clash with ANY entry in the
        // working directory makes the save fail and nothing is written.
        let clash = false;
        try {
          clash = fs.readdirSync(dir).some((n: string) => n.toLowerCase() === fileName.toLowerCase());
        } catch {
          clash = false;
        }
        if (!clash) {
          try { clash = fs.existsSync(fullPath); } catch { clash = false; }
        }
        if (clash) {
          return { ok: false, error: '"' + fileName + '" already exists in the working directory.' };
        }

        // 'wx' fails when the path already exists, which also covers the race
        // where the file appears between the check above and this write.
        try {
          fs.writeFileSync(fullPath, bytes, { flag: 'wx' });
        } catch (writeErr) {
          const code = (writeErr as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') {
            return { ok: false, error: '"' + fileName + '" already exists in the working directory.' };
          }
          throw writeErr;
        }
      } else {
        fs.writeFileSync(fullPath, bytes);
      }

      return { ok: true, path: fullPath, fileName };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to save image:', msg);
      return { ok: false, error: msg };
    }
  });

  ipcMain.handle('axle:switchAgent', (_e, modelName: string) => {
    // Switching is mostly a UI-side operation, but we verify the agent exists.
    // The tab will become the active one in the renderer.
    return agents.has(modelName);
  });

  ipcMain.handle('axle:getSkills', (_e, modelName?: string) => {
    const agent = resolveAgent(modelName);
    return agent?.getSkills() ?? 'No active model.';
  });

  ipcMain.handle('axle:reload', (_e, modelName?: string) => {
    const agent = resolveAgent(modelName);
    agent?.reload();
  });

  ipcMain.handle('axle:clear', (_e, modelName?: string) => {
    const agent = resolveAgent(modelName);
    agent?.clear();
  });

  ipcMain.handle('axle:cd', async (_e, dir: string, modelName?: string) => {
    const agent = resolveAgent(modelName);
    if (agent) {
      await agent.cd(dir);
    }
    // A directory change (the Change button's setWorkingDir + cd pair, or a
    // plain cd) starts a new context, so the remote listings cached for the
    // previous one are dropped.
    clearRemoteListingCache();
    return true;
  });

  // Request the running continuous task loop to stop. Returns whether an
  // agent was found and asked to stop.
  ipcMain.handle('axle:stop', (_e, modelName?: string) => {
    const agent = resolveAgent(modelName);
    if (agent) {
      agent.stop();
      return true;
    }
    return false;
  });

  ipcMain.handle('axle:validateDir', (_e, dir: string) => {
    try {
      // Remote (ssh://) paths do not exist on the local filesystem, so a local
      // fs check would always fail. Treat remote paths as valid here; the
      // remote tab validates them by listing the directory over SSH instead.
      const parsed = parsePath(dir);
      if (parsed.kind === 'remote') {
        return true;
      }
      const ok = fs.existsSync(parsed.path) && fs.statSync(parsed.path).isDirectory();
      if (!ok) {
        dialog.showErrorBox('Error', 'Invalid Directory!');
      }
      return ok;
    } catch {
      dialog.showErrorBox('Error', 'Invalid Directory!');
      return false;
    }
  });

  // Return the default working directory (current working directory of the app).
  ipcMain.handle('axle:getDefaultDir', () => {
    return process.cwd();
  });

  // List subdirectories of a given path (for the folder-selection dialog).
  ipcMain.handle('axle:listDir', (_e, dir: string) => {
    try {
      if (!dir) return [];
      // Remote (ssh://) paths are not on the local filesystem. Do NOT attempt
      // fs.readdirSync on them (that is what produced
      // "ENOENT: no such file or directory, scandir 'ssh://...'"). The remote
      // tab browses these via 'axle:listRemoteDir' over SSH instead.
      const parsed = parsePath(dir);
      if (parsed.kind === 'remote') {
        return [];
      }
      const entries = fs.readdirSync(parsed.path, { withFileTypes: true });
      const dirs = entries.filter(e => e.isDirectory()).map(e => e.name);
      return dirs;
    } catch (error) {
      console.error('[axle] Failed to list dir:', error);
      return [];
    }
  });

  // List a LOCAL directory's entries as { name, type } for BOTH files and
  // folders, in a stable order (folders first, then files). Used by the
  // right-side dock's 'Files' tab to render the working directory's
  // sub-folders and files as a tree.
  ipcMain.handle('axle:listEntries', (_e, dir: string) => {
    try {
      if (!dir) return [];
      // Remote (ssh://) paths are not on the local filesystem; the 'Files' tab
      // reports them as unavailable rather than attempting a local read.
      const parsed = parsePath(dir);
      if (parsed.kind === 'remote') {
        return [];
      }
      const entries = fs.readdirSync(parsed.path, { withFileTypes: true });
      const mapped = entries.map((e) => ({
        name: e.name,
        type: (e.isDirectory() ? 'folder' : 'file') as 'folder' | 'file',
      }));
      // Folders first, then files; each group sorted case-insensitively.
      mapped.sort((a, b) => {
        if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      });
      return mapped;
    } catch (error) {
      console.error('[axle] Failed to list entries:', error);
      return [];
    }
  });

  // ---- Git view support ------------------------------------------------
  //
  // The Files tab can switch to a 'git view' listing the changed files of the
  // working directory. Everything git-related runs HERE: the renderer is
  // sandboxed and cannot spawn processes. The three questions are kept apart -
  // is git installed, is this directory a repository, what changed - because the
  // UI answers them one at a time and shows a different message for each.

  /**
   * Run one git command in `cwd`. Resolves a verdict instead of throwing, so a
   * missing binary and a failed command are ordinary results the UI can report.
   */
  const runGit = (
    args: string[],
    cwd: string
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
    new Promise((resolve) => {
      execFile(
        'git',
        args,
        { cwd, timeout: 8000, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            resolve({ ok: false, stdout: stdout ?? '', stderr: (stderr || error.message) ?? '' });
            return;
          }
          resolve({ ok: true, stdout: stdout ?? '', stderr: stderr ?? '' });
        }
      );
    });

  // Quote one word for a POSIX shell, exactly like the other remote command
  // builders in this file: wrap in single quotes and close/reopen around every
  // embedded quote. Every word of a remote git command goes through it, so a
  // path containing spaces, quotes or a leading '-' cannot change the command.
  const quoteGitWord = (word: string): string => "'" + word.replace(/'/g, "'\\''") + "'";

  /**
   * Run one git command in `cwd` over an existing SSH session.
   *
   * The remote side is Linux-like, so the command is a POSIX one-liner built
   * from quoted words: `cd <cwd> && git <args>`. Resolves a verdict instead of
   * throwing, so 'git is not installed on the server' and 'the directory is
   * missing' are ordinary results the UI reports.
   */
  const runRemoteGit = async (
    target: SshTarget,
    args: string[],
    cwd: string
  ): Promise<{ ok: boolean; stdout: string; stderr: string }> => {
    const parts: string[] = [];
    parts.push('cd ' + quoteGitWord(cwd || '.') + ' &&');
    parts.push('git');
    for (const arg of args) {
      parts.push(quoteGitWord(arg));
    }
    try {
      const stdout = await sshExec(target, parts.join(' '));
      return { ok: true, stdout: stdout ?? '', stderr: '' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, stdout: '', stderr: message };
    }
  };

  /**
   * Resolve a remote directory to its ABSOLUTE POSIX path.
   *
   * `git rev-parse --show-toplevel` and `find` report absolute paths, and the
   * repository paths returned to the UI have to be stable ones, so the login
   * directory ('~' or an empty path) is expanded once, on the server, before any
   * other command runs. Returns null when the directory cannot be entered.
   */
  const resolveRemoteDir = async (target: SshTarget, dir: string): Promise<string | null> => {
    try {
      const stdout = await sshExec(target, 'cd ' + quoteGitWord(dir || '.') + ' && pwd');
      const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
      return lines.length > 0 ? lines[lines.length - 1].trim() : null;
    } catch {
      return null;
    }
  };

  /**
   * Probe git on a REMOTE directory, mirroring the local probe.
   *
   * The questions and the returned contract are identical to the local case -
   * is git installed, is this directory inside a repository, which IMMEDIATE
   * sub-directories are repositories - so the view needs no special case. Paths
   * are returned with the ssh:// scheme so a later gitStatus call is routed back
   * over SSH instead of being mistaken for a local path.
   */
  const remoteGitScan = async (
    serverName: string,
    remotePath: string,
    modelName?: string
  ): Promise<Record<string, unknown>> => {
    const resolved = resolveRemoteTarget(serverName, modelName);
    if (resolved.error || !resolved.target) {
      // SSH itself is unusable: this is the ONLY remaining 'remote' dead end.
      return {
        ok: false,
        installed: false,
        kind: 'none' as const,
        reason: 'remote' as const,
        dir: 'ssh://' + serverName + remotePath,
      };
    }
    const target = resolved.target;
    const prefix = 'ssh://' + serverName;

    const absDir = await resolveRemoteDir(target, remotePath);
    if (!absDir) {
      return { ok: false, installed: false, kind: 'none' as const, reason: 'remote' as const, dir: prefix + remotePath };
    }

    const version = await runRemoteGit(target, ['--version'], absDir);
    if (!version.ok) {
      return { ok: true, installed: false, kind: 'none' as const, dir: prefix + absDir, repos: [] };
    }

    const top = await runRemoteGit(target, ['rev-parse', '--show-toplevel'], absDir);
    if (top.ok && top.stdout.trim()) {
      return {
        ok: true,
        installed: true,
        kind: 'repo' as const,
        dir: prefix + absDir,
        repoRoot: prefix + top.stdout.trim(),
        repos: [],
      };
    }

    // Not a repository itself: probe the IMMEDIATE sub-directories only, exactly
    // like the local scan. `find -mindepth 2 -maxdepth 2` matches entries two
    // levels below the directory - that is <dir>/<sub>/.git and nothing deeper -
    // and matches both the directory form (a normal repository) and the file
    // form (a worktree or submodule), so neither is silently skipped.
    const repos: { name: string; path: string }[] = [];
    try {
      const stdout = await sshExec(
        target,
        'cd ' + quoteGitWord(absDir) + ' && find . -mindepth 2 -maxdepth 2 -name .git'
      );
      for (const rawLine of stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        // './dirA/.git' -> 'dirA'
        const rel = line.replace(/^\.\//, '').replace(/\/\.git$/, '');
        if (!rel || rel.indexOf('/') >= 0) {
          continue;
        }
        repos.push({ name: rel, path: prefix + absDir + '/' + rel });
      }
    } catch (error) {
      console.error('[axle] Failed to scan for remote git repositories:', error);
    }
    repos.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    return {
      ok: true,
      installed: true,
      kind: repos.length > 0 ? ('subrepos' as const) : ('none' as const),
      dir: prefix + absDir,
      repos,
    };
  };

  /**
   * Probe git availability and repository membership for a directory.
   *
   * The probe order is the one the UI narrates: `git --version` first (git may
   * simply not be installed, on any of the three platforms), then
   * `rev-parse --show-toplevel`, which answers BOTH 'this directory is a
   * repository' and 'this directory lives inside one' in a single call.
   *
   * When neither holds, only the IMMEDIATE sub-directories are probed for a
   * `.git` entry - the second level, never deeper - so a large tree cannot turn
   * this into a full filesystem walk.
   *
   * Resolves { ok, installed, kind, dir, repoRoot, repos } where `kind` is
   * 'repo' (dir is inside a repository), 'subrepos' (dir holds repositories)
   * or 'none'. A remote (ssh://) working directory reports { reason: 'remote' }
   * because there is no local filesystem to inspect.
   */
  ipcMain.handle('axle:gitScan', async (_e, dir?: string, modelName?: string) => {
    let target = dir || '';
    if (!target) {
      try {
        const cfg = new LlmConfig();
        target = (modelName ? cfg.getWorkingDir(modelName) : undefined) ?? process.cwd();
      } catch {
        target = process.cwd();
      }
    }

    let localPath = target;
    try {
      const parsed = parsePath(target);
      if (parsed.kind === 'remote') {
        // Remote (ssh://) working directory: the whole probe runs ON THE SERVER
        // through remoteGitScan, which reaches the host via sshExec - the SAME
        // cached SSH connection the Files tab browses with (remote.ts keeps one
        // client per buildSshCacheKey and only opens a new channel per command,
        // so a git call costs no new connection). Nothing local is inspected.
        return remoteGitScan(parsed.serverName || '', parsed.path || '', modelName);
      }
      localPath = parsed.path;
    } catch {
      localPath = target;
    }

    const version = await runGit(['--version'], localPath);
    if (!version.ok) {
      return { ok: true, installed: false, kind: 'none' as const, dir: localPath, repos: [] };
    }

    const top = await runGit(['rev-parse', '--show-toplevel'], localPath);
    if (top.ok && top.stdout.trim()) {
      return {
        ok: true,
        installed: true,
        kind: 'repo' as const,
        dir: localPath,
        repoRoot: top.stdout.trim(),
        repos: [],
      };
    }

    // Not a repository itself: probe the IMMEDIATE sub-directories only.
    const repos: { name: string; path: string }[] = [];
    try {
      const entries = fs.readdirSync(localPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const sub = path.join(localPath, entry.name);
        if (fs.existsSync(path.join(sub, '.git'))) {
          repos.push({ name: entry.name, path: sub });
        }
      }
    } catch (error) {
      console.error('[axle] Failed to scan for git repositories:', error);
    }
    repos.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    return {
      ok: true,
      installed: true,
      kind: repos.length > 0 ? ('subrepos' as const) : ('none' as const),
      dir: localPath,
      repos,
    };
  });

  /**
   * Read the changed files of a repository.
   *
   * `git status --porcelain=v1 -uall` is used rather than a human-readable
   * listing because its fixed 'XY <path>' layout is parseable: the two leading
   * columns are the index and worktree states, and a rename reports
   * 'old -> new', so only the NEW name is kept. `-uall` lists every untracked
   * file individually instead of collapsing a new directory into one entry.
   *
   * Resolves { ok, branch, repoRoot, changes } with one { path, status } row per
   * changed file, or { ok: false, error } when git refuses to report.
   */
  /**
   * Parse `git status --porcelain=v1` output into change rows.
   *
   * Shared by the LOCAL and the REMOTE branch so both report changes in exactly
   * the same shape: the two leading columns are the index and worktree states,
   * and a rename reports 'old -> new', so only the NEW name is kept. Anything
   * shorter than 'XY <path>' is not a file row and is skipped.
   *
   * The parser only reads git's stdout, so it is path-agnostic and is reused
   * verbatim for output collected over SSH.
   */
  const parsePorcelain = (stdout: string): { path: string; status: string }[] => {
    const changes: { path: string; status: string }[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.replace(/\r$/, '');
      // A porcelain line is 'XY <path>' - anything shorter is not a file row.
      if (trimmed.length < 4) {
        continue;
      }
      const code = trimmed.slice(0, 2);
      let filePath = trimmed.slice(3);
      const arrow = filePath.lastIndexOf(' -> ');
      if (arrow >= 0) {
        filePath = filePath.slice(arrow + 4);
      }
      changes.push({ path: filePath, status: code.trim() || '??' });
    }
    return changes;
  };

  ipcMain.handle('axle:gitStatus', async (_e, repoDir: string, modelName?: string) => {
    if (!repoDir) {
      return { ok: false, error: 'No repository directory was given.' };
    }

    // Split ssh:// targets off FIRST: they are read on the server, over the same
    // cached SSH connection the Files tab browses with (sshExec keeps one client
    // per buildSshCacheKey and only opens a new channel per command), and their
    // output runs through the very same porcelain parser below.
    let remoteServer = '';
    let remotePath = '';
    try {
      const parsed = parsePath(repoDir);
      if (parsed.kind === 'remote') {
        remoteServer = parsed.serverName || '';
        remotePath = parsed.path || '';
      }
    } catch {
      // Unparseable input is treated as a local path below.
    }

    if (remoteServer) {
      const resolved = resolveRemoteTarget(remoteServer, modelName);
      if (resolved.error || !resolved.target) {
        return { ok: false, branch: '', error: resolved.error || 'Unknown remote server' };
      }
      const target = resolved.target;

      const absDir = await resolveRemoteDir(target, remotePath);
      if (!absDir) {
        return {
          ok: false,
          branch: '',
          error: 'Cannot enter ' + remotePath + ' on ' + remoteServer + '.',
        };
      }

      const remoteBranch = await runRemoteGit(target, ['rev-parse', '--abbrev-ref', 'HEAD'], absDir);
      const branch = remoteBranch.ok ? remoteBranch.stdout.trim() : '';

      const remoteStatus = await runRemoteGit(target, ['status', '--porcelain=v1', '-uall'], absDir);
      if (!remoteStatus.ok) {
        return { ok: false, branch, error: remoteStatus.stderr.trim() || 'git status failed.' };
      }

      return {
        ok: true,
        branch,
        repoRoot: 'ssh://' + remoteServer + absDir,
        changes: parsePorcelain(remoteStatus.stdout),
      };
    }

    const branchResult = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir);
    const branch = branchResult.ok ? branchResult.stdout.trim() : '';

    const status = await runGit(['status', '--porcelain=v1', '-uall'], repoDir);
    if (!status.ok) {
      return { ok: false, branch, error: status.stderr.trim() || 'git status failed.' };
    }

    return { ok: true, branch, repoRoot: repoDir, changes: parsePorcelain(status.stdout) };
  });

  /**
   * Read the history of the current branch for the git view's History pane.
   *
   * The story is told in TWO halves, meeting at a real git FORK POINT:
   * - the current branch's own commits, from `merge-base HEAD <parent>` down to
   *   HEAD, i.e. everything done since the branch was created;
   * - the parent branch's commits up to that same fork point, i.e. the history
   *   the branch inherited before it existed.
   *
   * The parent is the branch's configured upstream when there is one, else the
   * first of main/master/develop/trunk that exists - the conventional trunk it
   * was most likely cut from. When none of that resolves (a repository with a
   * single branch, say), the pane still shows the plain log of HEAD rather than
   * nothing at all.
   *
   * A remote (ssh://) repository is read ON THE SERVER over the same cached SSH
   * connection gitStatus uses; both runners are folded into one helper so the
   * logic below is written once.
   */
  ipcMain.handle('axle:gitLog', async (_e, repoDir: string, modelName?: string) => {
    if (!repoDir) {
      return { ok: false, error: 'No repository directory was given.' };
    }

    let remoteServer = '';
    let remotePath = '';
    try {
      const parsed = parsePath(repoDir);
      if (parsed.kind === 'remote') {
        remoteServer = parsed.serverName || '';
        remotePath = parsed.path || '';
      }
    } catch {
      // Unparseable input is treated as a local path below.
    }

    /** Run git either locally or on the server, with one result shape. */
    let run = (args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> =>
      runGit(args, repoDir);

    if (remoteServer) {
      const resolved = resolveRemoteTarget(remoteServer, modelName);
      if (resolved.error || !resolved.target) {
        return { ok: false, error: resolved.error || 'Unknown remote server' };
      }
      const target = resolved.target;

      const absDir = await resolveRemoteDir(target, remotePath);
      if (!absDir) {
        return { ok: false, error: 'Cannot enter ' + remotePath + ' on ' + remoteServer + '.' };
      }

      run = (args: string[]) => runRemoteGit(target, args, absDir);
    }

    const branchResult = await run(['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchResult.ok ? branchResult.stdout.trim() : '';

    // Field and record separators the commit subject can never contain, so a
    // subject with pipes or dashes still parses correctly.
    const LOG_FORMAT = '--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e';

    /** Turn a raw log into commit rows, tagging each with its `own` verdict. */
    const parseLog = (stdout: string, own: boolean): {
      hash: string;
      shortHash: string;
      author: string;
      date: string;
      subject: string;
      own: boolean;
      branch: string;
    }[] => {
      const rows: {
        hash: string;
        shortHash: string;
        author: string;
        date: string;
        subject: string;
        own: boolean;
        branch: string;
      }[] = [];
      for (const record of stdout.split('\u001e')) {
        const text = record.replace(/^\r?\n/, '');
        if (!text) {
          continue;
        }
        const parts = text.split('\u001f');
        if (parts.length < 5) {
          continue;
        }
        rows.push({
          hash: parts[0],
          shortHash: parts[1],
          author: parts[2],
          date: parts[3],
          subject: parts[4],
          own,
          branch: own ? branch : '',
        });
      }
      return rows;
    };

    // Candidate parents, best first: the configured upstream, then the trunk
    // names a branch is conventionally cut from.
    const candidates: string[] = [];
    if (branch && branch !== 'HEAD') {
      const upstream = await run(['config', '--get', 'branch.' + branch + '.merge']);
      const configured = upstream.ok ? upstream.stdout.trim() : '';
      if (configured) {
        candidates.push(configured.replace(/^refs\/heads\//, ''));
      }
    }
    // Each trunk name is tried as a local branch and then as a remote-tracking
    // ref: a fresh clone often carries the parent only as 'origin/main', and
    // without that fallback the pane would show a plain log on a branch that
    // evidently HAS a parent.
    for (const name of ['main', 'master', 'develop', 'trunk']) {
      candidates.push(name);
      candidates.push('origin/' + name);
    }

    let parent = '';
    let forkPoint = '';
    for (const candidate of candidates) {
      if (!candidate || candidate === branch) {
        continue;
      }
      // A candidate only counts when it RESOLVES. Requiring a non-empty sha
      // as well as ok covers the remote runner, whose shell reports a missing
      // ref as a failed command - and covers a caller that resolves emptily.
      const exists = await run(['rev-parse', '--verify', '--quiet', candidate]);
      if (!exists.ok || !exists.stdout.trim()) {
        continue;
      }
      const base = await run(['merge-base', 'HEAD', candidate]);
      const baseSha = base.ok ? base.stdout.trim() : '';
      if (!baseSha) {
        continue;
      }
      // A fork point equal to the parent's own tip is the NORMAL case - a
      // branch cut from a trunk that has not moved since - so it is accepted,
      // not skipped: the commit at the fork point is simply the newest of the
      // inherited rows.
      parent = candidate;
      forkPoint = baseSha;
      break;
    }

    if (!parent || !forkPoint) {
      const plain = await run(['log', '-n', '80', LOG_FORMAT, 'HEAD']);
      if (!plain.ok) {
        return { ok: false, branch, error: plain.stderr.trim() || 'git log failed.' };
      }
      return { ok: true, branch, commits: parseLog(plain.stdout, true) };
    }

    const own = await run(['log', '-n', '200', LOG_FORMAT, forkPoint + '..HEAD']);
    if (!own.ok) {
      return { ok: false, branch, parent, error: own.stderr.trim() || 'git log failed.' };
    }

    const inherited = await run(['log', '-n', '50', LOG_FORMAT, forkPoint]);
    const inheritedRows = inherited.ok
      ? parseLog(inherited.stdout, false).map((row) => ({ ...row, branch: parent }))
      : [];

    return {
      ok: true,
      branch,
      parent,
      forkPoint,
      commits: parseLog(own.stdout, true).concat(inheritedRows),
    };
  });

  /**
   * Read BOTH versions of one changed file, for the git view's whole-file diff.
   *
   * The two sides are the HEAD blob ('before') and the working-tree file
   * ('after'). Either may legitimately be MISSING - an untracked or newly added
   * file has no HEAD version, a deleted one has no working-tree version - so a
   * failed read on ONE side yields an empty text instead of an error: an absent
   * side is exactly what an addition and a deletion look like in a diff.
   *
   * Binary content is refused (a NUL byte decides, the same test the editor's
   * byte sniff uses) and so is a side larger than MAX_DIFF_BYTES, because the
   * renderer's diff is quadratic in the worst case and a huge file would freeze
   * the tab. A remote (ssh://) repository reads both sides ON THE SERVER over
   * the same cached SSH connection gitStatus uses.
   *
   * Resolves { ok, before, after } or { ok: false, error }.
   */
  ipcMain.handle('axle:gitFileDiff', async (_e, repoDir: string, filePath: string, modelName?: string) => {
    if (!repoDir || !filePath) {
      return { ok: false, error: 'A repository directory and a file path are required.' };
    }

    // git reports repo-relative paths. Normalize the separators so one helper
    // serves Windows ('\\') and a POSIX server ('/'), and drop a leading './'
    // that the remote scan can leave behind.
    const rel = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    // The path is joined to the repository root below, so an escaping path is
    // refused here rather than resolved: '..' would step outside the repository.
    if (!rel || rel === '..' || rel.startsWith('../') || rel.indexOf('/../') >= 0) {
      return { ok: false, error: 'The file is outside the repository.' };
    }

    const MAX_DIFF_BYTES = 2 * 1024 * 1024;

    /** Refuse a side the renderer must never try to diff. */
    const verdictOf = (before: string, after: string): { ok: boolean; error?: string; binary?: boolean } => {
      if (before.indexOf('\u0000') >= 0 || after.indexOf('\u0000') >= 0) {
        return { ok: false, binary: true, error: 'This file is binary, so it has no text diff.' };
      }
      if (before.length > MAX_DIFF_BYTES || after.length > MAX_DIFF_BYTES) {
        return { ok: false, error: 'This file is too large to diff (over 2 MB).' };
      }
      return { ok: true };
    };

    // Split ssh:// targets off FIRST: their two sides are read on the server,
    // exactly like gitStatus does, so nothing local is inspected.
    let remoteServer = '';
    let remotePath = '';
    try {
      const parsed = parsePath(repoDir);
      if (parsed.kind === 'remote') {
        remoteServer = parsed.serverName || '';
        remotePath = parsed.path || '';
      }
    } catch {
      // Unparseable input is treated as a local path below.
    }

    if (remoteServer) {
      const resolved = resolveRemoteTarget(remoteServer, modelName);
      if (resolved.error || !resolved.target) {
        return { ok: false, error: resolved.error || 'Unknown remote server' };
      }
      const target = resolved.target;

      const absDir = await resolveRemoteDir(target, remotePath);
      if (!absDir) {
        return { ok: false, error: 'Cannot enter ' + remotePath + ' on ' + remoteServer + '.' };
      }

      // 'before' comes from git so a failed lookup (an untracked file) simply
      // leaves it empty; 'after' is a plain cat of the working-tree file.
      const remoteBefore = await runRemoteGit(target, ['show', 'HEAD:' + rel], absDir);
      const beforeText = remoteBefore.ok ? remoteBefore.stdout : '';

      let afterText = '';
      try {
        afterText = await sshExec(target, 'cd ' + quoteGitWord(absDir) + ' && cat ' + quoteGitWord(rel));
      } catch {
        afterText = '';
      }

      const verdict = verdictOf(beforeText, afterText);
      if (!verdict.ok) {
        return { ok: false, binary: verdict.binary, error: verdict.error };
      }
      return { ok: true, before: beforeText, after: afterText };
    }

    const beforeResult = await runGit(['show', 'HEAD:' + rel], repoDir);
    const beforeText = beforeResult.ok ? beforeResult.stdout : '';

    let afterText = '';
    let afterBinary = false;
    try {
      const bytes = fs.readFileSync(path.join(repoDir, rel));
      if (bytes.length > MAX_DIFF_BYTES) {
        return { ok: false, error: 'This file is too large to diff (over 2 MB).' };
      }
      // Tested on the BYTES, before any decoding: a binary buffer's toString()
      // has already lost the information a text diff would need.
      if (bytes.indexOf(0) >= 0) {
        afterBinary = true;
      }
      afterText = afterBinary ? '' : bytes.toString('utf8');
    } catch {
      // No working-tree file: this is a deletion, and an empty side says so.
      afterText = '';
    }

    if (afterBinary) {
      return { ok: false, binary: true, error: 'This file is binary, so it has no text diff.' };
    }

    const verdict = verdictOf(beforeText, afterText);
    if (!verdict.ok) {
      return { ok: false, binary: verdict.binary, error: verdict.error };
    }

    return { ok: true, before: beforeText, after: afterText };
  });

  /**
   * DISCARD every change of one file, the git view's per-row RESET action.
   *
   * What 'discard' means depends on what kind of change the file carries, and
   * git itself is asked rather than the row's badge (`git status --porcelain --
   * <path>`), so the outcome can never drift from git's own verdict:
   *
   *  - '??' (untracked) or a staged addition ('A' in the index column) has NO
   *    committed version to go back to, so the file is DELETED. Restoring it
   *    would be meaningless and `git checkout` would simply fail.
   *  - every other change (modified, deleted, renamed, staged edits) is put
   *    back to its HEAD content in BOTH the index and the working tree, which
   *    is what a reader means by 'undo my work on this file'.
   *
   * A path that leaves the repository is refused here rather than resolved,
   * exactly as gitFileDiff does, because the path is joined to the root below.
   * A remote (ssh://) repository is reset ON THE SERVER over the same cached
   * SSH connection the other git calls use.
   *
   * Resolves { ok, removed } or { ok: false, error }.
   */
  ipcMain.handle('axle:gitResetFile', async (_e, repoDir: string, filePath: string, modelName?: string) => {
    if (!repoDir || !filePath) {
      return { ok: false, error: 'A repository directory and a file path are required.' };
    }

    // Same normalisation as gitFileDiff: git speaks repo-relative, '/'-separated
    // paths, and a remote scan can leave a leading './' behind.
    const rel = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel === '..' || rel.startsWith('../') || rel.indexOf('/../') >= 0) {
      return { ok: false, error: 'The file is outside the repository.' };
    }

    /**
     * The two porcelain status columns of `rel` ('' when git reports nothing).
     *
     * An empty verdict means git sees no change for this path - the file was
     * already clean, or another process reset it first - which is reported as
     * success: the reader asked for 'no changes' and that is now true.
     */
    const statusCode = (stdout: string): string => {
      for (const line of stdout.split('\n')) {
        const trimmed = line.replace(/\r$/, '');
        if (trimmed.trim().length > 0) {
          return trimmed.slice(0, 2);
        }
      }
      return '';
    };

    /**
     * Whether the change has no HEAD version, i.e. discarding must DELETE it.
     *
     * '??' is an untracked file and 'A' in either column is an addition; both
     * describe content git has never committed, so there is nothing to restore.
     */
    const deletesInsteadOfRestores = (code: string): boolean =>
      code === '??' || code.charAt(0) === 'A' || code.charAt(1) === 'A';

    // Split ssh:// targets off FIRST: their file lives on the server, so no
    // local path - and no local fs call - is involved.
    let remoteServer = '';
    let remotePath = '';
    try {
      const parsed = parsePath(repoDir);
      if (parsed.kind === 'remote') {
        remoteServer = parsed.serverName || '';
        remotePath = parsed.path || '';
      }
    } catch {
      // Unparseable input is treated as a local path below.
    }

    if (remoteServer) {
      const resolved = resolveRemoteTarget(remoteServer, modelName);
      if (resolved.error || !resolved.target) {
        return { ok: false, error: resolved.error || 'Unknown remote server' };
      }
      const target = resolved.target;

      const absDir = await resolveRemoteDir(target, remotePath);
      if (!absDir) {
        return { ok: false, error: 'Cannot enter ' + remotePath + ' on ' + remoteServer + '.' };
      }

      const remoteStatus = await runRemoteGit(target, ['status', '--porcelain', '--', rel], absDir);
      if (!remoteStatus.ok) {
        return { ok: false, error: remoteStatus.stderr.trim() || 'git status failed.' };
      }
      const code = statusCode(remoteStatus.stdout);
      if (!code) {
        return { ok: true, removed: false };
      }

      if (deletesInsteadOfRestores(code)) {
        try {
          await sshExec(target, 'cd ' + quoteGitWord(absDir) + ' && rm -f ' + quoteGitWord(rel));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          return { ok: false, error: message };
        }
        // The file is gone from the work tree: the search listing is stale.
        clearRemoteListingCache();
        return { ok: true, removed: true };
      }

      // Restore BOTH sides from HEAD. 'restore' needs git 2.23+, so a failure
      // falls back to the older 'checkout HEAD --' form rather than giving up.
      const restored = await runRemoteGit(
        target,
        ['restore', '--source=HEAD', '--staged', '--worktree', '--', rel],
        absDir
      );
      if (restored.ok) {
        // The file is back in the work tree: the search listing is stale.
        clearRemoteListingCache();
        return { ok: true, removed: false };
      }
      const checkedOut = await runRemoteGit(target, ['checkout', 'HEAD', '--', rel], absDir);
      if (checkedOut.ok) {
        clearRemoteListingCache();
        return { ok: true, removed: false };
      }
      return {
        ok: false,
        error:
          checkedOut.stderr.trim() ||
          restored.stderr.trim() ||
          'git refused to restore this file.',
      };
    }

    const status = await runGit(['status', '--porcelain', '--', rel], repoDir);
    if (!status.ok) {
      return { ok: false, error: status.stderr.trim() || 'git status failed.' };
    }
    const code = statusCode(status.stdout);
    if (!code) {
      return { ok: true, removed: false };
    }

    if (deletesInsteadOfRestores(code)) {
      // The path is joined to the repository root here, so containment is
      // re-checked on the RESOLVED path: the '..' guard above already caught a
      // relative escape, and this catches a symlinked parent that would step
      // outside the repository anyway.
      const rootResolved = path.resolve(repoDir);
      const fileResolved = path.resolve(rootResolved, rel);
      if (fileResolved !== rootResolved && !fileResolved.startsWith(rootResolved + path.sep)) {
        return { ok: false, error: 'The file is outside the repository.' };
      }
      try {
        await fs.promises.rm(fileResolved, { force: true });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, error: message };
      }
      return { ok: true, removed: true };
    }

    const restored = await runGit(
      ['restore', '--source=HEAD', '--staged', '--worktree', '--', rel],
      repoDir
    );
    if (restored.ok) {
      return { ok: true, removed: false };
    }
    const checkedOut = await runGit(['checkout', 'HEAD', '--', rel], repoDir);
    if (checkedOut.ok) {
      return { ok: true, removed: false };
    }
    return {
      ok: false,
      error:
        checkedOut.stderr.trim() || restored.stderr.trim() || 'git refused to restore this file.',
    };
  });

  /**
   * Parse `git show --name-status` output into commit file rows.
   *
   * Each line is `<status>\t<path>` for a one-path change or
   * `<status>\t<old>\t<new>` for a rename/copy (the status may carry a score,
   * e.g. 'R100'). The path the reader cares about is always the LAST field, so
   * a rename reports its NEW name - exactly how parsePorcelain treats a working
   * tree rename. The status is trimmed of its score to the bare letter so the
   * pane can reuse the same badge colours as the changed-file list.
   */
  const parseNameStatus = (stdout: string): { path: string; status: string }[] => {
    const files: { path: string; status: string }[] = [];
    for (const line of stdout.split('\n')) {
      const trimmed = line.replace(/\r$/, '');
      if (!trimmed) {
        continue;
      }
      const parts = trimmed.split('\t');
      if (parts.length < 2) {
        continue;
      }
      const code = parts[0].trim();
      const letter = code.charAt(0) || '?';
      const filePath = parts[parts.length - 1];
      if (!filePath) {
        continue;
      }
      files.push({ path: filePath, status: letter });
    }
    return files;
  };

  /**
   * List the files ONE commit changed, for the git view's History pane.
   *
   * `git show --name-status --pretty=format:` prints only the changed files of
   * the commit (the empty pretty format suppresses the commit header and the
   * diff body). A remote (ssh://) repository is read ON THE SERVER over the same
   * cached SSH connection gitStatus uses, and its output runs through the very
   * same name-status parser, so both worlds report identical rows.
   *
   * Resolves { ok, files } or { ok: false, error }.
   */
  ipcMain.handle('axle:gitCommitFiles', async (_e, repoDir: string, commit: string, modelName?: string) => {
    if (!repoDir || !commit) {
      return { ok: false, error: 'A repository directory and a commit are required.' };
    }

    let remoteServer = '';
    let remotePath = '';
    try {
      const parsed = parsePath(repoDir);
      if (parsed.kind === 'remote') {
        remoteServer = parsed.serverName || '';
        remotePath = parsed.path || '';
      }
    } catch {
      // Unparseable input is treated as a local path below.
    }

    if (remoteServer) {
      const resolved = resolveRemoteTarget(remoteServer, modelName);
      if (resolved.error || !resolved.target) {
        return { ok: false, error: resolved.error || 'Unknown remote server' };
      }
      const target = resolved.target;

      const absDir = await resolveRemoteDir(target, remotePath);
      if (!absDir) {
        return { ok: false, error: 'Cannot enter ' + remotePath + ' on ' + remoteServer + '.' };
      }

      const shown = await runRemoteGit(
        target,
        ['show', '--name-status', '--pretty=format:', commit],
        absDir
      );
      if (!shown.ok) {
        return { ok: false, error: shown.stderr.trim() || 'git show failed.' };
      }
      return { ok: true, files: parseNameStatus(shown.stdout) };
    }

    const shown = await runGit(['show', '--name-status', '--pretty=format:', commit], repoDir);
    if (!shown.ok) {
      return { ok: false, error: shown.stderr.trim() || 'git show failed.' };
    }
    return { ok: true, files: parseNameStatus(shown.stdout) };
  });

  /**
   * Read BOTH versions of one file at a single COMMIT, for the History pane's
   * whole-file diff of a file listed under a commit.
   *
   * Unlike gitFileDiff (HEAD against the working tree) this compares the commit
   * against its FIRST PARENT: `before` is `<commit>^:<path>` and `after` is
   * `<commit>:<path>`. A root commit has no parent, and an added or deleted file
   * has no counterpart on one side, so a failed read there simply yields an
   * empty text - an absent side is exactly what an addition and a deletion look
   * like in a diff, not an error. Binary content and oversized sides are refused
   * for the same reasons as gitFileDiff.
   *
   * Resolves { ok, before, after } or { ok: false, error }.
   */
  ipcMain.handle(
    'axle:gitCommitFileDiff',
    async (_e, repoDir: string, commit: string, filePath: string, modelName?: string) => {
      if (!repoDir || !commit || !filePath) {
        return { ok: false, error: 'A repository directory, a commit and a file path are required.' };
      }

      const rel = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!rel || rel === '..' || rel.startsWith('../') || rel.indexOf('/../') >= 0) {
        return { ok: false, error: 'The file is outside the repository.' };
      }

      const MAX_DIFF_BYTES = 2 * 1024 * 1024;

      let remoteServer = '';
      let remotePath = '';
      try {
        const parsed = parsePath(repoDir);
        if (parsed.kind === 'remote') {
          remoteServer = parsed.serverName || '';
          remotePath = parsed.path || '';
        }
      } catch {
        // Unparseable input is treated as a local path below.
      }

      if (remoteServer) {
        const resolved = resolveRemoteTarget(remoteServer, modelName);
        if (resolved.error || !resolved.target) {
          return { ok: false, error: resolved.error || 'Unknown remote server' };
        }
        const target = resolved.target;

        const absDir = await resolveRemoteDir(target, remotePath);
        if (!absDir) {
          return { ok: false, error: 'Cannot enter ' + remotePath + ' on ' + remoteServer + '.' };
        }

        const remoteBefore = await runRemoteGit(target, ['show', commit + '^:' + rel], absDir);
        const beforeText = remoteBefore.ok ? remoteBefore.stdout : '';
        const remoteAfter = await runRemoteGit(target, ['show', commit + ':' + rel], absDir);
        const afterText = remoteAfter.ok ? remoteAfter.stdout : '';

        if (beforeText.indexOf('\u0000') >= 0 || afterText.indexOf('\u0000') >= 0) {
          return { ok: false, binary: true, error: 'This file is binary, so it has no text diff.' };
        }
        if (beforeText.length > MAX_DIFF_BYTES || afterText.length > MAX_DIFF_BYTES) {
          return { ok: false, error: 'This file is too large to diff (over 2 MB).' };
        }
        return { ok: true, before: beforeText, after: afterText };
      }

      const beforeResult = await runGit(['show', commit + '^:' + rel], repoDir);
      const beforeText = beforeResult.ok ? beforeResult.stdout : '';
      const afterResult = await runGit(['show', commit + ':' + rel], repoDir);
      const afterText = afterResult.ok ? afterResult.stdout : '';

      if (beforeText.indexOf('\u0000') >= 0 || afterText.indexOf('\u0000') >= 0) {
        return { ok: false, binary: true, error: 'This file is binary, so it has no text diff.' };
      }
      if (beforeText.length > MAX_DIFF_BYTES || afterText.length > MAX_DIFF_BYTES) {
        return { ok: false, error: 'This file is too large to diff (over 2 MB).' };
      }
      return { ok: true, before: beforeText, after: afterText };
    }
  );

  // Read the persisted working directory for a model.
  ipcMain.handle('axle:getWorkingDir', (_e, modelName: string) => {
    try {
      const cfg = new LlmConfig();
      return cfg.getWorkingDir(modelName) ?? process.cwd();
    } catch {
      return '';
    }
  });

  // Classify a model's persisted working directory as 'remote' or 'local'.
  // The folder-selection dialog calls this when it opens so it can show the
  // LOCAL tab for a local working dir and the REMOTE tab for an ssh:// one.
  //
  // Returns a serializable descriptor (the resolved `server` config object is
  // intentionally dropped; the renderer only needs the kind/serverName/path):
  //   { kind: 'remote', serverName: string, path: string }  or
  //   { kind: 'local',  path: string }
  ipcMain.handle('axle:getWorkingDirInfo', (_e, modelName?: string) => {
    let workingDir: string;
    try {
      const cfg = new LlmConfig();
      workingDir = (modelName ? cfg.getWorkingDir(modelName) : undefined) ?? process.cwd();
    } catch {
      workingDir = process.cwd();
    }

    try {
      const parsed = parsePath(workingDir);
      return parsed;
    } catch {
      // Unparseable/empty working dir -> treat as local cwd.
      return { kind: 'local', path: process.cwd() };
    }
  });

  // Return the per-model working-directory history used by the folder-selection
  // dialog's history drop-down. The history belongs to the AGENT (it lives in
  // <appHome>/settings/<model>.json and is written by AxleAgent.cd), so resolve
  // the agent instead of reading the file here: a single writer/reader pair
  // keeps the in-memory and on-disk copies in step.
  ipcMain.handle('axle:getWorkingDirHistory', (_e, modelName?: string) => {
    try {
      const agent = resolveAgent(modelName);
      if (agent) {
        return agent.getWorkingDirHistory();
      }
    } catch (e) {
      console.error('[axle] Failed to read working dir history:', e);
    }
    // Always answer with a well-formed (empty) history so the drop-down can
    // render its 'no entries yet' state instead of failing to open.
    return { local: [], remote: [] };
  });

  // Return the configured remote servers (from the 'ssh'/'scp' skills in
  // .skill.config) for the folder-selection dialog's 'remote' tab drop-down.
  ipcMain.handle('axle:getRemoteServers', () => {
    try {
      return getRemoteServers();
    } catch {
      return [];
    }
  });

  // Return the FULL `.skill.config` document (every skill entry and all of its
  // config items) for the Skill Configuration dialog (src/skillConfig.ts).
  // Falls back to an empty document so the dialog always opens.
  ipcMain.handle('axle:getSkillConfigs', () => {
    try {
      return getFullSkillConfig();
    } catch {
      return { skill_configs: [] };
    }
  });

  // Persist the FULL `.skill.config` document sent by the Skill Configuration
  // dialog, overwriting the file. Returns { ok: true } on success or
  // { ok: false, error } when the write fails, so the dialog can report it.
  ipcMain.handle('axle:saveSkillConfigs', (_e, config: ReturnType<typeof getFullSkillConfig>) => {
    try {
      saveFullSkillConfig(config);

      // The skill configuration lives on each agent's Runtime, so the agents
      // that are already running would keep serving the PRE-save document.
      // Reload it from disk for every ACTIVE agent (the `agents` map holds
      // exactly those - inactive models have no agent) so the next skill
      // execution sees the edited configuration.
      for (const [modelName, agent] of Array.from(agents.entries())) {
        try {
          agent.reloadSkillConfig();
        } catch (error) {
          console.error('[axle] Failed to reload skill config for', modelName, error);
        }
      }

      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  // List sub-directories of a directory on a REMOTE server, over SSH. Used by
  // the folder-selection dialog's 'remote' tab to browse the remote home dir
  // exactly like the local tab. `serverName` matches a RemoteServer.name from
  // getRemoteServers(); the SSH connection details come from getSkillConfig.
  // When `remotePath` is empty we start from the login (home) directory.
  ipcMain.handle('axle:listRemoteDir', async (_e, serverName: string, remotePath?: string, includeFiles?: boolean, modelName?: string) => {
    try {
      // Resolve the SSH connection details through the SHARED resolver (see
      // resolveRemoteTarget above). It performs the lookup this handler used to
      // inline - the AGENT's cached full skill config (the agent's Runtime
      // already holds the parsed `.skill.config`, so it is not re-read per
      // connection), preferring the 'ssh' skill entry and falling back to
      // 'scp' - and returns the same cache key the SFTP-based handlers use.
      // Going through it keeps listing and editing in lockstep, so a future
      // change to credential or permission resolution applies to both.
      const resolved = resolveRemoteTarget(serverName, modelName);
      if (resolved.error || !resolved.target) {
        return {
          path: '',
          dirs: [],
          error: resolved.error || `Unknown remote server: ${serverName}`,
        };
      }
      const target = resolved.target;

      // Single-quote a remote path so it stays safe when embedded in the shell
      // command executed on the remote host (replaces the removed
      // shellSingleQuote helper).
      const quoteRemotePath = (p: string): string => "'" + p.replace(/'/g, "'\\''") + "'";

      // Default to the login (home) dir when no path is supplied. `cd` with no
      // argument goes home; otherwise we cd into the (single-quoted) path.
      const dirExpr = remotePath ? `cd ${quoteRemotePath(remotePath)}` : 'cd';
      // NOTE: with includeFiles=true we deliberately KEEP the trailing '/'
      // that `ls -p` appends to DIRECTORY names, so the renderer can tell
      // folders (name ends with '/') apart from files (name does not) and show
      // the correct icon per entry. Without includeFiles we only want dirs, so
      // we filter to names ending in '/' and strip that marker.
      const remoteCmd = includeFiles
        ? `${dirExpr} && pwd && ls -1Ap`
        : `${dirExpr} && pwd && ls -1Ap | grep '/$' | sed 's#/$##'`;

      // Run the command over a CACHED SSH connection (see src/core/remote.ts)
      // instead of opening a new one per listing. The connection is kept open
      // for the next call and automatically replaced when it has dropped;
      // sshExec retries the command exactly once over a fresh connection if
      // the cached one turned out to be dead.
      const stdout = await sshExec(target, remoteCmd);

      const lines = stdout.split(/\r?\n/).filter((l) => l.length > 0);
      const resolvedPath = lines.length > 0 ? lines[0] : (remotePath || '');
      const dirs = lines.slice(1);
      return { path: resolvedPath, dirs, error: '' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to list remote dir:', msg);
      return { path: '', dirs: [], error: msg };
    }
  });

  // ---- Filesystem change watching (right-dock 'Files' tab) ----
  //
  // The 'Files' tab watches ONLY the current working directory and the
  // sub-directories the user has EXPANDED. Each watch observes a single
  // directory (non-recursive); the renderer adds a watch when a folder row is
  // expanded and removes it (plus all its expanded descendants) when it is
  // collapsed. Changes are debounced per directory (~200ms) to coalesce the
  // burst of events an editor/save produces, then pushed to the renderer over
  // 'axle:fsChanged' so it can re-list just that directory.
  const FS_DEBOUNCE_MS = 200;

  ipcMain.handle('axle:watchDir', (e, dir: string): boolean => {
    try {
      if (!dir) return false;
      // Remote (ssh://) paths have no local OS watcher; ignore them.
      const parsed = parsePath(dir);
      if (parsed.kind === 'remote') return false;

      const abs = path.resolve(parsed.path);
      // Already watching: keep the existing watcher (deduped by resolved path).
      if (dirWatchers.has(abs)) return true;

      const sender = e.sender;
      const watcher = fs.watch(abs, { persistent: false }, () => {
        const entry = dirWatchers.get(abs);
        if (!entry) return;
        // Coalesce rapid events into a single notification.
        if (entry.timer) clearTimeout(entry.timer);
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (!entry.webContents.isDestroyed()) {
            entry.webContents.send('axle:fsChanged', { dir: entry.origDir });
          }
        }, FS_DEBOUNCE_MS);
      });

      watcher.on('error', () => {
        // The directory was most likely deleted or renamed: drop quietly.
        const entry = dirWatchers.get(abs);
        if (entry) {
          if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
          try { entry.watcher.close(); } catch { /* already gone */ }
          dirWatchers.delete(abs);
        }
      });

      dirWatchers.set(abs, { watcher, timer: null, webContents: sender, origDir: dir });
      return true;
    } catch (error) {
      console.error('[axle] Failed to watch dir:', error);
      return false;
    }
  });

  ipcMain.handle('axle:unwatchDir', (_e, dir: string): boolean => {
    try {
      if (!dir) return false;
      const parsed = parsePath(dir);
      if (parsed.kind === 'remote') return false;
      const abs = path.resolve(parsed.path);
      const entry = dirWatchers.get(abs);
      if (entry) {
        if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
        try { entry.watcher.close(); } catch { /* already gone */ }
        dirWatchers.delete(abs);
      }
      return true;
    } catch (error) {
      console.error('[axle] Failed to unwatch dir:', error);
      return false;
    }
  });

  // Stop EVERY directory watcher (used when the Files tab is disposed or the
  // working directory changes) so no stale watchers linger.
  ipcMain.handle('axle:unwatchAll', (): boolean => {
    stopAllDirWatchers();
    return true;
  });

  // ---- File editing (right-dock 'Files' tab -> 'Edit' dialog) ----
  //
  // The renderer is sandboxed and cannot touch the filesystem, and the shared
  // helpers in src/common/common.ts import fs/ssh2, so they can only run HERE.
  // The three channels below decide whether a file may be edited and perform
  // the raw (un-fenced) text read/write the editor dialog needs.

  // Report whether a file may be opened in the Edit dialog. The gate differs by
  // location:
  //   - LOCAL file: BOTH gates apply, i.e. its extension must be present in one
  //     of the shared text/code maps AND its leading bytes must look like text
  //     (isProbablyTextFile), so a binary file is always refused.
  //   - REMOTE (ssh://) file: the buffer-based text check ALONE decides, because
  //     the leading bytes are sniffed over SFTP with isProbablyTextBuffer. No
  //     extension whitelist is applied: on a remote host a text file often has
  //     no extension or one the shared maps do not list (Makefile, .gitignore,
  //     .bashrc, README, ...), and the byte sniff already rejects binaries.
  ipcMain.handle('axle:canEditFile', async (_e, filePath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!filePath) {
        return { editable: false, reason: 'No file selected' };
      }
      const parsed = parsePath(filePath);

      // Remote (ssh://) file: the check runs over SFTP. On a remote host a text
      // file frequently has NO extension or one the shared whitelist does not
      // list (Makefile, .gitignore, .bashrc, README, config templates, ...), so
      // requiring whitelist membership made ordinary text files uneditable in
      // remote working dirs. The buffer-based text check is authoritative
      // instead: the leading bytes are sniffed THROUGH the connection with the
      // same isProbablyTextBuffer helper the local path uses, so every text
      // file is editable and every binary file is still refused.
      if (parsed.kind === 'remote') {
        const resolved = resolveRemoteTarget(parsed.serverName, modelName);
        if (resolved.error || !resolved.target || !resolved.key) {
          return { editable: false, reason: resolved.error || 'Unknown remote server' };
        }
        remoteKey = resolved.key;

        const remoteExt = path.posix.extname(parsed.path).toLowerCase();
        const remoteWhitelisted = Boolean(
          CODE_EXTENSION_LANGUAGE_MAP[remoteExt] ||
          TEXT_EXTENSION_MIME_MAP[remoteExt] ||
          PURE_TEXT_EXTENSION_MIME_MAP[remoteExt]
        );
        if (remoteWhitelisted) {
          return { editable: true, reason: ''};
        }

        const sftp = await getRemoteSftp(resolved.target, resolved.key);
        const head = await sftpReadHead(sftp, parsed.path, REMOTE_SNIFF_BYTES);
        if (isProbablyTextBuffer(head)) {
          return { editable: true, reason: '' };
        }
        return { editable: false, reason: '' };
      }

      const target = parsed.path;
      if (!fs.statSync(target).isFile()) {
        return { editable: false, reason: 'Not a file' };
      }
      // Extension whitelist: the same maps the read skills use, so anything
      // they treat as code/structured text/pure text is editable here.
      const ext = path.extname(target).toLowerCase();
      const whitelisted = Boolean(
        CODE_EXTENSION_LANGUAGE_MAP[ext] ||
        TEXT_EXTENSION_MIME_MAP[ext] ||
        PURE_TEXT_EXTENSION_MIME_MAP[ext]
      );
      if (whitelisted) {
        return { editable: true, reason: ''}
      }
      // Byte test: an extension alone cannot prove a file is text, so sniff
      // the leading bytes and refuse anything that looks binary.
      if (isProbablyTextFile(target)) {
        return { editable: true, reason: '' };
      }
      return { editable: false, reason: '' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to check file editability:', msg);
      return { editable: false, reason: msg };
    }
  });

  // Read a file as RAW text for the editor dialog. This deliberately does NOT
  // use the shared readFile()/readTextFile() helpers: those wrap code files in
  // a markdown code fence (and render CSV/TSV as a table), which must never be
  // loaded into an editable buffer.
  ipcMain.handle('axle:readFileRaw', async (_e, filePath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!filePath) {
        return { ok: false, error: 'No file selected' };
      }
      const parsed = parsePath(filePath);

      // Remote (ssh://) file: fetch the bytes over SFTP and decode them as
      // utf-8. The content is returned RAW (no code fence) so it can be edited.
      if (parsed.kind === 'remote') {
        const resolved = resolveRemoteTarget(parsed.serverName, modelName);
        if (resolved.error || !resolved.target || !resolved.key) {
          return { ok: false, error: resolved.error || 'Unknown remote server' };
        }
        remoteKey = resolved.key;
        const sftp = await getRemoteSftp(resolved.target, resolved.key);
        const buffer = await sftpReadFileBuffer(sftp, parsed.path);
        return { ok: true, content: buffer.toString('utf-8') };
      }

      const content = fs.readFileSync(parsed.path, 'utf-8');
      return { ok: true, content };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to read file:', msg);
      return { ok: false, error: msg };
    }
  });

  // Write the edited text back to the file. The directory watcher the 'Files'
  // tab opened fires on this change, so the listing refreshes by itself and no
  // explicit refresh is needed here.
  ipcMain.handle('axle:writeFileRaw', async (_e, filePath: string, content: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!filePath) {
        return { ok: false, error: 'No file selected' };
      }
      const parsed = parsePath(filePath);

      // Remote (ssh://) file: persist the edited text over SFTP. The session is
      // the cached one, so a save does not open a new SSH connection.
      if (parsed.kind === 'remote') {
        const resolved = resolveRemoteTarget(parsed.serverName, modelName);
        if (resolved.error || !resolved.target || !resolved.key) {
          return { ok: false, error: resolved.error || 'Unknown remote server' };
        }
        remoteKey = resolved.key;
        const sftp = await getRemoteSftp(resolved.target, resolved.key);
        await sftpWriteFile(sftp, parsed.path, content ?? '');
        // The directory listing behind the quick search is stale now (the file
        // may be new, or it may be a .gitignore that just changed the rules).
        clearRemoteListingCache();
        return { ok: true };
      }

      fs.writeFileSync(parsed.path, content ?? '', 'utf-8');
      return { ok: true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to write file:', msg);
      return { ok: false, error: msg };
    }
  });

  // ---- File actions for the right-dock 'Files' tab ----
  //
  // The four channels below implement the New File / New Folder / Copy File /
  // Delete buttons in the Files tab toolbar. LOCAL paths are handled with fs;
  // ssh:// paths go through the CACHED SFTP session (getRemoteSftp ->
  // getSshConn), so none of them opens a new SSH connection: repeated clicks
  // reuse the very same cached connection the listing and the editor use.
  //
  // Every handler resolves { ok, error? } and never throws, so the renderer can
  // surface the message with window.alert. Names are validated HERE as well as
  // in the renderer, so a typed name can never escape its parent directory.

  /** True when `name` is a bare file/folder name (no separators, no dot-dirs). */
  function isPlainEntryName(name: string): boolean {
    if (!name) return false;
    if (name === '.' || name === '..') return false;
    if (name.indexOf('/') >= 0) return false;
    if (name.indexOf('\\') >= 0) return false;
    return true;
  }

  /** Join a NAME onto a REMOTE directory (Linux-like: '/' separator only). */
  function joinRemoteEntry(dir: string, name: string): string {
    const base = (dir || '').replace(/\/+$/, '');
    return base + '/' + name;
  }

  /** Resolve with the SFTP stat of `remotePath`, or null when it is missing. */
  function sftpTryStat(sftp: any, remotePath: string): Promise<any | null> {
    return new Promise<any | null>((resolve) => {
      sftp.stat(remotePath, (err: any, stats: any) => resolve(err ? null : stats));
    });
  }

  /** Promisified SFTP mkdir: NON-recursive, so an existing folder is an error. */
  function sftpMkdirStrict(sftp: any, remotePath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      sftp.mkdir(remotePath, (err: any) => (err ? reject(err) : resolve()));
    });
  }

  /** Promisified SFTP unlink (removes a FILE). */
  function sftpUnlink(sftp: any, remotePath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      sftp.unlink(remotePath, (err: any) => (err ? reject(err) : resolve()));
    });
  }

  /** Promisified SFTP rmdir (removes an EMPTY directory). */
  function sftpRmdir(sftp: any, remotePath: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      sftp.rmdir(remotePath, (err: any) => (err ? reject(err) : resolve()));
    });
  }

  /** Promisified SFTP readdir. Entries carry `filename` and `attrs`. */
  function sftpReaddir(sftp: any, remotePath: string): Promise<any[]> {
    return new Promise<any[]>((resolve, reject) => {
      sftp.readdir(remotePath, (err: any, list: any[]) => (err ? reject(err) : resolve(list || [])));
    });
  }

  /** True when a readdir entry is a directory (attrs first, longname second). */
  function remoteEntryIsDir(entry: any): boolean {
    try {
      if (entry && entry.attrs && typeof entry.attrs.isDirectory === 'function') {
        return entry.attrs.isDirectory();
      }
    } catch {
      /* fall through to the longname test */
    }
    return typeof entry?.longname === 'string' && entry.longname.startsWith('d');
  }

  /** Read a whole remote file as a Buffer (used by the copy handler). */
  function sftpReadBuffer(sftp: any, remotePath: string): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      sftp.readFile(remotePath, (err: any, data: Buffer) => (err ? reject(err) : resolve(data)));
    });
  }

  /** Write a Buffer to a remote file (used by the copy handler). */
  function sftpWriteBuffer(sftp: any, remotePath: string, data: Buffer): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      sftp.writeFile(remotePath, data, (err: any) => (err ? reject(err) : resolve()));
    });
  }

  /** Depth-first removal of a REMOTE directory tree (files, then the folder). */
  async function removeRemoteTree(sftp: any, remotePath: string): Promise<void> {
    const entries = await sftpReaddir(sftp, remotePath);
    for (const entry of entries) {
      const name = String(entry?.filename ?? '');
      if (!name || name === '.' || name === '..') continue;
      const child = joinRemoteEntry(remotePath, name);
      if (remoteEntryIsDir(entry)) {
        await removeRemoteTree(sftp, child);
      } else {
        await sftpUnlink(sftp, child);
      }
    }
    await sftpRmdir(sftp, remotePath);
  }

  /** Resolve an ssh:// path to its SSH target, or to a ready error message. */
  function resolveEntryTarget(
    parsed: any,
    modelName?: string
  ): { target?: SshTarget; key?: string; error?: string } {
    const resolved = resolveRemoteTarget(parsed.serverName, modelName);
    if (resolved.error || !resolved.target || !resolved.key) {
      return { error: resolved.error || 'Unknown remote server' };
    }
    return { target: resolved.target, key: resolved.key };
  }

  /** Create an EMPTY file. An existing file is never truncated. */
  ipcMain.handle('axle:createFile', async (_e, filePath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!filePath) {
        return { ok: false, error: 'No file selected' };
      }
      const parsed = parsePath(filePath);
      const name =
        parsed.kind === 'remote' ? path.posix.basename(parsed.path) : path.basename(parsed.path);
      if (!isPlainEntryName(name)) {
        return { ok: false, error: 'Invalid file name.' };
      }

      if (parsed.kind === 'remote') {
        const t = resolveEntryTarget(parsed, modelName);
        if (t.error || !t.target || !t.key) {
          return { ok: false, error: t.error || 'Unknown remote server' };
        }
        remoteKey = t.key;
        const sftp = await getRemoteSftp(t.target, t.key);
        // sftpWriteFile would silently truncate, so refuse an existing entry.
        if (await sftpTryStat(sftp, parsed.path)) {
          return { ok: false, error: 'A file or folder named "' + name + '" already exists.' };
        }
        await sftpWriteBuffer(sftp, parsed.path, Buffer.from('', 'utf-8'));
        // The new entry must show up in the next quick search.
        clearRemoteListingCache();
        return { ok: true };
      }

      // LOCAL: the 'wx' flag creates the file only when it does not exist yet.
      fs.writeFileSync(parsed.path, '', { encoding: 'utf-8', flag: 'wx' });
      return { ok: true };
    } catch (error) {
      if (remoteKey) dropRemoteSftp(remoteKey);
      if ((error as any)?.code === 'EEXIST') {
        return { ok: false, error: 'A file or folder with that name already exists.' };
      }
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to create file:', msg);
      return { ok: false, error: msg };
    }
  });

  /** Create a folder. Not recursive: an existing folder is refused. */
  ipcMain.handle('axle:createFolder', async (_e, dirPath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!dirPath) {
        return { ok: false, error: 'No folder selected' };
      }
      const parsed = parsePath(dirPath);
      const name =
        parsed.kind === 'remote' ? path.posix.basename(parsed.path) : path.basename(parsed.path);
      if (!isPlainEntryName(name)) {
        return { ok: false, error: 'Invalid folder name.' };
      }

      if (parsed.kind === 'remote') {
        const t = resolveEntryTarget(parsed, modelName);
        if (t.error || !t.target || !t.key) {
          return { ok: false, error: t.error || 'Unknown remote server' };
        }
        remoteKey = t.key;
        const sftp = await getRemoteSftp(t.target, t.key);
        // sftpMkdir (the recursive helper) ignores errors, so it cannot report
        // a clash; stat first and use the strict, non-recursive mkdir.
        if (await sftpTryStat(sftp, parsed.path)) {
          return { ok: false, error: 'A file or folder named "' + name + '" already exists.' };
        }
        await sftpMkdirStrict(sftp, parsed.path);
        // The new folder must show up in the next quick search.
        clearRemoteListingCache();
        return { ok: true };
      }

      fs.mkdirSync(parsed.path);
      return { ok: true };
    } catch (error) {
      if (remoteKey) dropRemoteSftp(remoteKey);
      if ((error as any)?.code === 'EEXIST') {
        return { ok: false, error: 'A file or folder with that name already exists.' };
      }
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to create folder:', msg);
      return { ok: false, error: msg };
    }
  });

  /** Copy a FILE (folders are refused). An existing destination is refused. */
  ipcMain.handle('axle:copyFile', async (_e, srcPath: string, destPath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!srcPath || !destPath) {
        return { ok: false, error: 'No source or destination given' };
      }
      const src = parsePath(srcPath);
      const dest = parsePath(destPath);

      // Copying stays inside one world: local -> local, or remote -> remote on
      // the SAME server. A cross-world copy is refused rather than silently
      // transferring bytes over a connection the user did not ask for.
      if (src.kind !== dest.kind) {
        return {
          ok: false,
          error: 'Copying between a local folder and a remote server is not supported.'
        };
      }

      if (src.kind === 'remote') {
        if (src.serverName !== dest.serverName) {
          return { ok: false, error: 'Copying between two remote servers is not supported.' };
        }
        const t = resolveEntryTarget(src, modelName);
        if (t.error || !t.target || !t.key) {
          return { ok: false, error: t.error || 'Unknown remote server' };
        }
        remoteKey = t.key;
        const sftp = await getRemoteSftp(t.target, t.key);

        const srcStat = await sftpTryStat(sftp, src.path);
        if (!srcStat) {
          return { ok: false, error: 'The file to copy no longer exists.' };
        }
        if (typeof srcStat.isDirectory === 'function' && srcStat.isDirectory()) {
          return { ok: false, error: 'Only files can be copied.' };
        }
        if (await sftpTryStat(sftp, dest.path)) {
          return { ok: false, error: 'A file or folder with that name already exists.' };
        }

        const buffer = await sftpReadBuffer(sftp, src.path);
        await sftpWriteBuffer(sftp, dest.path, buffer);
        return { ok: true };
      }

      // LOCAL copy: refuse folders and never overwrite an existing entry.
      const stats = fs.statSync(src.path);
      if (stats.isDirectory()) {
        return { ok: false, error: 'Only files can be copied.' };
      }
      if (fs.existsSync(dest.path)) {
        return { ok: false, error: 'A file or folder with that name already exists.' };
      }
      fs.copyFileSync(src.path, dest.path);
      return { ok: true };
    } catch (error) {
      if (remoteKey) dropRemoteSftp(remoteKey);
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to copy file:', msg);
      return { ok: false, error: msg };
    }
  });

  /**
   * First free name for a paste, derived from `name`: the name itself when it is
   * free, otherwise 'stem copy.ext', 'stem copy 2.ext', ... The `exists` probe is
   * async so a REMOTE destination can be checked over SFTP without a second code
   * path.
   */
  async function uniqueEntryName(
    name: string,
    exists: (candidate: string) => Promise<boolean>
  ): Promise<string> {
    if (!(await exists(name))) return name;
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let candidate = stem + ' copy' + ext;
    let n = 2;
    while (await exists(candidate)) {
      candidate = stem + ' copy ' + n + ext;
      n += 1;
    }
    return candidate;
  }

  /** Recursive REMOTE -> REMOTE copy on ONE cached SFTP session. */
  async function copyRemoteTree(sftp: any, src: string, dest: string): Promise<void> {
    const stats = await sftpTryStat(sftp, src);
    if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
      await sftpMkdirStrict(sftp, dest);
      const entries = await sftpReaddir(sftp, src);
      for (const entry of entries) {
        const childName = String(entry?.filename ?? '');
        if (!childName || childName === '.' || childName === '..') continue;
        await copyRemoteTree(
          sftp,
          joinRemoteEntry(src, childName),
          joinRemoteEntry(dest, childName)
        );
      }
      return;
    }
    const buffer = await sftpReadBuffer(sftp, src);
    await sftpWriteBuffer(sftp, dest, buffer);
  }

  /** Recursive REMOTE -> LOCAL copy (files are written with fs). */
  async function copyRemoteTreeToLocal(sftp: any, src: string, dest: string): Promise<void> {
    const stats = await sftpTryStat(sftp, src);
    if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
      fs.mkdirSync(dest);
      const entries = await sftpReaddir(sftp, src);
      for (const entry of entries) {
        const childName = String(entry?.filename ?? '');
        if (!childName || childName === '.' || childName === '..') continue;
        await copyRemoteTreeToLocal(
          sftp,
          joinRemoteEntry(src, childName),
          path.join(dest, childName)
        );
      }
      return;
    }
    fs.writeFileSync(dest, await sftpReadBuffer(sftp, src));
  }

  /** Recursive LOCAL -> REMOTE copy (folders are created over SFTP). */
  async function copyLocalTreeToRemote(sftp: any, src: string, dest: string): Promise<void> {
    const stats = fs.statSync(src);
    if (stats.isDirectory()) {
      await sftpMkdirStrict(sftp, dest);
      for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        await copyLocalTreeToRemote(
          sftp,
          path.join(src, entry.name),
          joinRemoteEntry(dest, entry.name)
        );
      }
      return;
    }
    await sftpWriteBuffer(sftp, dest, fs.readFileSync(src));
  }

  /**
   * Copy a file OR a folder, recursively, for the 'Files' tab's Paste action.
   * Unlike axle:copyFile this accepts folders and EVERY world combination:
   * local -> local, remote -> remote on the same server, local -> remote and
   * remote -> local. The destination is auto-renamed ('name copy', 'name copy
   * 2', ...) so an existing entry is never overwritten, and the final path is
   * returned in `path` so the renderer can tell the user what was created.
   */
  ipcMain.handle('axle:copyEntry', async (_e, srcPath: string, destPath: string, modelName?: string) => {
    const remoteKeys: string[] = [];
    try {
      if (!srcPath || !destPath) {
        return { ok: false, error: 'No source or destination given' };
      }
      const src = parsePath(srcPath);
      const dest = parsePath(destPath);

      // Two DIFFERENT remote hosts cannot be bridged implicitly.
      if (src.kind === 'remote' && dest.kind === 'remote' && src.serverName !== dest.serverName) {
        return { ok: false, error: 'Copying between two remote servers is not supported.' };
      }

      // A folder can never be pasted inside itself or inside its own subtree.
      const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (flat(dest.path).startsWith(flat(src.path) + '/')) {
        return { ok: false, error: 'A folder cannot be pasted inside itself.' };
      }

      // The source must exist before any connection is opened for the target.
      let srcIsDir = false;
      let srcSftp: any = null;
      if (src.kind === 'remote') {
        const t = resolveEntryTarget(src, modelName);
        if (t.error || !t.target || !t.key) {
          return { ok: false, error: t.error || 'Unknown remote server' };
        }
        remoteKeys.push(t.key);
        srcSftp = await getRemoteSftp(t.target, t.key);
        const stats = await sftpTryStat(srcSftp, src.path);
        if (!stats) {
          return { ok: false, error: 'The item to copy no longer exists.' };
        }
        srcIsDir = typeof stats.isDirectory === 'function' && stats.isDirectory();
      } else {
        if (!fs.existsSync(src.path)) {
          return { ok: false, error: 'The item to copy no longer exists.' };
        }
        srcIsDir = fs.statSync(src.path).isDirectory();
      }

      // Destination session: the SAME cached one when both ends are remote.
      let destSftp: any = null;
      if (dest.kind === 'remote') {
        if (srcSftp) {
          destSftp = srcSftp;
        } else {
          const t = resolveEntryTarget(dest, modelName);
          if (t.error || !t.target || !t.key) {
            return { ok: false, error: t.error || 'Unknown remote server' };
          }
          remoteKeys.push(t.key);
          destSftp = await getRemoteSftp(t.target, t.key);
        }
      }

      // Split the requested destination into its directory and entry name.
      const destDir =
        dest.kind === 'remote' ? path.posix.dirname(dest.path) : path.dirname(dest.path);
      const wantedName =
        dest.kind === 'remote' ? path.posix.basename(dest.path) : path.basename(dest.path);
      if (!wantedName || wantedName === '.' || wantedName === '..') {
        return { ok: false, error: 'Invalid destination name.' };
      }

      const exists = async (candidate: string): Promise<boolean> => {
        if (dest.kind === 'remote') {
          return Boolean(await sftpTryStat(destSftp, joinRemoteEntry(destDir, candidate)));
        }
        return fs.existsSync(path.join(destDir, candidate));
      };
      const finalName = await uniqueEntryName(wantedName, exists);
      const finalPath =
        dest.kind === 'remote' ? joinRemoteEntry(destDir, finalName) : path.join(destDir, finalName);

      if (src.kind === 'local' && dest.kind === 'local') {
        if (srcIsDir) {
          fs.cpSync(src.path, finalPath, { recursive: true, errorOnExist: true, force: false });
        } else {
          fs.copyFileSync(src.path, finalPath);
        }
      } else if (src.kind === 'remote' && dest.kind === 'remote') {
        await copyRemoteTree(srcSftp, src.path, finalPath);
      } else if (src.kind === 'remote') {
        await copyRemoteTreeToLocal(srcSftp, src.path, finalPath);
      } else {
        await copyLocalTreeToRemote(destSftp, src.path, finalPath);
      }

      // Only a REMOTE destination changes a cached remote listing.
      if (dest.kind === 'remote') {
        clearRemoteListingCache();
      }

      return {
        ok: true,
        path: dest.kind === 'remote' ? 'ssh://' + (dest.serverName || '') + finalPath : finalPath
      };
    } catch (error) {
      for (const key of remoteKeys) dropRemoteSftp(key);
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to copy entry:', msg);
      return { ok: false, error: msg };
    }
  });

  /** Promise wrapper for the SFTP rename used by axle:moveEntry. */
  const sftpRename = (sftp: any, from: string, to: string): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      sftp.rename(from, to, (err: unknown) => (err ? reject(err) : resolve()));
    });

  /**
   * MOVE a file or a folder INTO a destination directory, for drag-and-drop in
   * the 'Files' tab.
   *
   * The destination is a DIRECTORY, not a full path: dropping onto a folder (or
   * onto the listing itself) moves the entry there under its OWN name, so the
   * renderer never owns a rename policy and the name cannot be silently changed
   * by a drop. A move within one directory is a no-op that reports success
   * rather than an error, because the user's drag simply ended where it started.
   *
   * Stays inside one world, exactly like axle:copyFile: local -> local, or
   * remote -> remote on the SAME server. A cross-world drag is refused instead of
   * quietly becoming a transfer over a connection the user did not ask for.
   * Rename (not copy+delete) is what keeps a large file a single metadata
   * operation on both filesystems.
   */
  ipcMain.handle('axle:moveEntry', async (_e, srcPath: string, destDirPath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!srcPath || !destDirPath) {
        return { ok: false, error: 'No source or destination given' };
      }
      const src = parsePath(srcPath);
      const dest = parsePath(destDirPath);

      if (src.kind !== dest.kind) {
        return {
          ok: false,
          error: 'Moving between a local folder and a remote server is not supported.'
        };
      }
      if (src.kind === 'remote' && src.serverName !== dest.serverName) {
        return { ok: false, error: 'Moving between two remote servers is not supported.' };
      }

      // The entry keeps its own name; only its directory changes.
      const name = src.kind === 'remote'
        ? path.posix.basename(src.path)
        : path.basename(src.path);
      if (!name || name === '.' || name === '..') {
        return { ok: false, error: 'That entry cannot be moved.' };
      }

      const sep = src.kind === 'remote' ? '/' : path.sep;
      const destDir = dest.path.replace(/[\\/]+$/, '');
      const finalPath = destDir + sep + name;

      // A folder can never be moved inside itself or inside its own subtree.
      const flat = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
      if (flat(finalPath) === flat(src.path)) {
        // Dropped back where it came from: nothing to do, and nothing to undo.
        return { ok: true, path: srcPath };
      }
      if (flat(finalPath).startsWith(flat(src.path) + '/')) {
        return { ok: false, error: 'A folder cannot be moved inside itself.' };
      }

      if (src.kind === 'remote') {
        const t = resolveEntryTarget(src, modelName);
        if (t.error || !t.target || !t.key) {
          return { ok: false, error: t.error || 'Unknown remote server' };
        }
        remoteKey = t.key;
        const sftp = await getRemoteSftp(t.target, t.key);

        if (!(await sftpTryStat(sftp, src.path))) {
          return { ok: false, error: 'The item to move no longer exists.' };
        }
        if (await sftpTryStat(sftp, finalPath)) {
          return { ok: false, error: 'A file or folder with that name already exists there.' };
        }
        await sftpRename(sftp, src.path, finalPath);
        // Both the old and the new location are stale in the search listing.
        clearRemoteListingCache();
        return { ok: true, path: 'ssh://' + (src.serverName || '') + finalPath };
      }

      if (!fs.existsSync(src.path)) {
        return { ok: false, error: 'The item to move no longer exists.' };
      }
      if (fs.existsSync(finalPath)) {
        return { ok: false, error: 'A file or folder with that name already exists there.' };
      }
      fs.renameSync(src.path, finalPath);
      return { ok: true, path: finalPath };
    } catch (error) {
      if (remoteKey) dropRemoteSftp(remoteKey);
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to move entry:', msg);
      return { ok: false, error: msg };
    }
  });

  /** Delete a file, or a folder together with everything inside it. */
  ipcMain.handle('axle:deleteEntry', async (_e, targetPath: string, modelName?: string) => {
    let remoteKey = '';
    try {
      if (!targetPath) {
        return { ok: false, error: 'Nothing selected' };
      }
      const parsed = parsePath(targetPath);

      if (parsed.kind === 'remote') {
        const t = resolveEntryTarget(parsed, modelName);
        if (t.error || !t.target || !t.key) {
          return { ok: false, error: t.error || 'Unknown remote server' };
        }
        remoteKey = t.key;
        const sftp = await getRemoteSftp(t.target, t.key);

        const stats = await sftpTryStat(sftp, parsed.path);
        if (!stats) {
          return { ok: false, error: 'That entry no longer exists.' };
        }
        if (typeof stats.isDirectory === 'function' && stats.isDirectory()) {
          await removeRemoteTree(sftp, parsed.path);
        } else {
          await sftpUnlink(sftp, parsed.path);
        }
        // The deleted entry (and its whole subtree) must leave the search.
        clearRemoteListingCache();
        return { ok: true };
      }

      const stats = fs.statSync(parsed.path);
      if (stats.isDirectory()) {
        fs.rmSync(parsed.path, { recursive: true, force: false });
      } else {
        fs.unlinkSync(parsed.path);
      }
      return { ok: true };
    } catch (error) {
      if (remoteKey) dropRemoteSftp(remoteKey);
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to delete entry:', msg);
      return { ok: false, error: msg };
    }
  });

  // ---- System (OS) clipboard for FILES ----
  //
  // The Files tab's Copy/Paste prefer the OPERATING SYSTEM clipboard for LOCAL
  // entries, so a file copied in the app can be pasted into Explorer/Finder and
  // a file copied there can be pasted into the app. Windows carries the list in
  // CF_HDROP: a DROPFILES header followed by a double-null-terminated list of
  // paths. Other platforms are served best-effort through a file URI list.
  // Remote (ssh://) paths have no OS representation, so they are filtered out on
  // BOTH sides and keep using the renderer's in-memory clipboard.

  /** Offset of the path list inside a Windows DROPFILES structure. */
  const DROPFILES_HEADER_SIZE = 20;

  /** Build a Windows CF_HDROP buffer: DROPFILES header + UTF-16LE path list. */
  function buildDropFiles(filePaths: string[]): Buffer {
    const header = Buffer.alloc(DROPFILES_HEADER_SIZE);
    // pFiles: byte offset where the path list begins, directly after the header.
    header.writeUInt32LE(DROPFILES_HEADER_SIZE, 0);
    // pt.x / pt.y: the drop point, unused when pasting.
    header.writeInt32LE(0, 4);
    header.writeInt32LE(0, 8);
    // fNC: not a non-client-area drop.
    header.writeInt32LE(0, 12);
    // fWide: TRUE, so the list is UTF-16LE rather than ANSI.
    header.writeInt32LE(1, 16);

    const parts: Buffer[] = [header];
    for (const filePath of filePaths) {
      parts.push(Buffer.from(filePath + '\u0000', 'utf16le'));
    }
    // The list itself ends with one extra null terminator.
    parts.push(Buffer.from('\u0000', 'utf16le'));
    return Buffer.concat(parts);
  }

  /** Parse a Windows CF_HDROP buffer into its paths. Malformed data yields []. */
  function parseDropFiles(buf: Buffer): string[] {
    const files: string[] = [];
    try {
      if (!buf || buf.length <= DROPFILES_HEADER_SIZE) return files;
      const pFiles = buf.readUInt32LE(0);
      const wide = buf.readInt32LE(16) !== 0;
      if (pFiles < DROPFILES_HEADER_SIZE || pFiles >= buf.length) return files;

      let offset = pFiles;
      let current = '';
      if (wide) {
        while (offset + 1 < buf.length) {
          const code = buf.readUInt16LE(offset);
          offset += 2;
          if (code === 0) {
            // An empty entry marks the end of the list.
            if (!current) break;
            files.push(current);
            current = '';
          } else {
            current += String.fromCharCode(code);
          }
        }
      } else {
        while (offset < buf.length) {
          const byte = buf[offset];
          offset += 1;
          if (byte === 0) {
            if (!current) break;
            files.push(current);
            current = '';
          } else {
            current += String.fromCharCode(byte);
          }
        }
      }
    } catch {
      /* Malformed clipboard payload: report nothing rather than throwing. */
    }
    return files;
  }

  /** 'file:///C:/a/b.txt' -> 'C:\\a\\b.txt' (POSIX paths keep their leading '/'). */
  function decodeClipboardUri(line: string): string | null {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return null;
    if (!/^file:\/\//i.test(trimmed)) {
      // Some desktops put a bare absolute path in the text formats.
      return path.isAbsolute(trimmed) ? trimmed : null;
    }
    let rest = trimmed.replace(/^file:\/\//i, '');
    // A 'localhost' authority carries no meaning for a local file.
    if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
    let decoded = rest;
    try {
      decoded = decodeURIComponent(rest);
    } catch {
      decoded = rest;
    }
    // Windows URLs look like '/C:/dir/file'; drop the leading slash.
    if (/^\/[a-zA-Z]:\//.test(decoded)) {
      return decoded.slice(1).replace(/\//g, '\\');
    }
    return decoded.startsWith('/') ? decoded : '/' + decoded;
  }

  /**
   * MIME type used by this Electron version to address a RAW system clipboard
   * format (documented on Clipboard.has): CF_HDROP and friends live here.
   */
  function osClipboardFormatMime(format: string): string {
    return 'electron application/osclipboard;format="' + format + '"';
  }

  /**
   * Read a raw clipboard format as bytes, or null when it is absent.
   *
   * This Electron release exposes only the modern async Clipboard API (has /
   * read / readText / write / writeText); the synchronous readBuffer/
   * writeBuffer pair is gone. Raw formats are therefore addressed through the
   * custom MIME above and their payload comes back as a Blob.
   */
  async function readRawClipboardFormat(format: string): Promise<Buffer | null> {
    try {
      const mime = osClipboardFormatMime(format);
      if (!(await clipboard.has(mime))) return null;
      const items = await clipboard.read();
      for (const item of items) {
        const entry = item as unknown as {
          types?: string[];
          getType?: (type: string) => Promise<unknown>;
        };
        if (!entry || !Array.isArray(entry.types) || entry.types.indexOf(mime) < 0) continue;
        if (typeof entry.getType !== 'function') continue;
        const payload = await entry.getType(mime);
        const blob = payload as { arrayBuffer?: () => Promise<ArrayBuffer> };
        if (blob && typeof blob.arrayBuffer === 'function') {
          return Buffer.from(await blob.arrayBuffer());
        }
        if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Local paths currently on the OS clipboard (remote paths are dropped). */
  async function readClipboardFileList(): Promise<string[]> {
    const keepLocal = (list: string[]): string[] => {
      const out: string[] = [];
      for (const raw of list) {
        if (typeof raw !== 'string') continue;
        // Clipboard payloads are not always bare paths: Explorer/file managers
        // quote the text representation ("C:\\dir\\file.txt"), the wide
        // formats keep their NUL padding, some desktops prefix file://, and a
        // copied folder keeps a trailing separator. Paste derives the PASTED
        // FILE NAME from this path's basename, so any of those would end up in
        // the name ('file.txt"'). Every platform and format funnels through
        // here, so the path is cleaned once, at the source.
        const candidate = raw
          .replace(/\u0000+$/, '')
          .trim()
          .replace(/^"([\s\S]*)"$/, '$1')
          .trim()
          .replace(/^file:\/\/(?:localhost)?/i, '');
        if (!candidate) continue;
        try {
          if (parsePath(candidate).kind === 'remote') continue;
        } catch {
          continue;
        }
        // Windows can hand back an 8.3 SHORT alias ('DGREFR~1.csv') instead of
        // the real long name: a single-file copy published through the legacy
        // FileName/FileNameW formats keeps the short form, and an Explorer
        // CF_HDROP entry carries whichever short entry the file was created
        // under. Paste derives the new entry's NAME from this path's basename,
        // so a short alias silently renames the copy. realpath() resolves an
        // 8.3 alias to its real long path (a documented Windows behaviour) and
        // needs no extra API call; a path that no longer exists, or a path the
        // OS refuses, keeps the string the clipboard carried.
        let resolved = candidate;
        try {
          resolved = fs.realpathSync.native(candidate.replace(/[\\/]+$/, '')) || candidate;
        } catch {
          resolved = candidate;
        }
        if (!out.includes(resolved)) out.push(resolved);
      }
      return out;
    };

    try {
      if (process.platform === 'win32') {
        // Every list-shaped source is COLLECTED and UNIONED; none of them
        // returns early. Electron's async clipboard can hand back a CF_HDROP
        // blob that holds only the FIRST path of a multiple-file copy, so a
        // 'return keepLocal(dropped)' would silently drop the rest of the
        // selection before the text list below is ever read. That early return
        // is exactly why a multi-file copy used to paste a single entry.
        const dropPaths: string[] = [];
        const dropBuffer = await readRawClipboardFormat('CF_HDROP');
        if (dropBuffer) {
          const dropped = parseDropFiles(dropBuffer);
          if (dropped.length) dropPaths.push(...dropped);
        }

        // A MULTI-FILE copy is published as a NEWLINE-SEPARATED list in the
        // TEXT formats ('text/uri-list' / CF_UNICODETEXT), which Explorer always
        // sets, while the legacy FileNameW / FileName formats read below carry
        // only the FIRST path. Reading the text list recovers every copied file
        // even when CF_HDROP is missing OR TRUNCATED, so it is consulted next to
        // CF_HDROP rather than only when CF_HDROP yields nothing.
        const textPaths: string[] = [];
        try {
          const uriList = await readRawClipboardFormat('text/uri-list');
          const rawText =
            uriList && uriList.length > 0 ? uriList.toString('utf8') : await clipboard.readText();
          if (rawText && rawText.length > 0 && rawText.length <= 8192) {
            for (const line of rawText.split(/\r?\n/)) {
              // decodeClipboardUri handles both a file:// URI list and bare
              // absolute paths; existsSync rejects anything that is not a real
              // file, so ordinary text on the clipboard is never mistaken for
              // a copied file.
              const decoded = decodeClipboardUri(line);
              if (!decoded) continue;
              try {
                if (!fs.existsSync(decoded)) continue;
              } catch {
                continue;
              }
              textPaths.push(decoded);
            }
          }
        } catch {
          // Reading the text formats is best-effort; the name formats below
          // still handle a single copied file.
        }

        // The UNION of both list-shaped sources: CF_HDROP first (Explorer's
        // native form), then the text list. keepLocal de-duplicates the
        // overlap, so an entry reported by both appears once, and it also
        // expands any Windows 8.3 alias to the real long name.
        if (dropPaths.length || textPaths.length) {
          return keepLocal(dropPaths.concat(textPaths));
        }

        // A single-file copy (some dialogs) exposes only the name formats.
        const wide = await readRawClipboardFormat('FileNameW');
        if (wide && wide.length) {
          const text = wide.toString('utf16le').replace(/\u0000+$/, '');
          if (text) return keepLocal([text]);
        }
        const ansi = await readRawClipboardFormat('FileName');
        if (ansi && ansi.length) {
          const text = ansi.toString('latin1').replace(/\u0000+$/, '');
          if (text) return keepLocal([text]);
        }
        return [];
      }

      // POSIX: the plain-text payload holds either file URIs (one per line) or
      // absolute paths. Both forms are decoded; a candidate only counts when it
      // really exists, so unrelated text (a web URL, a sentence) is ignored.
      const text = await clipboard.readText();
      if (!text || text.length > 8192) return [];
      const fromText: string[] = [];
      for (const line of text.split(/\r?\n/)) {
        const decoded = decodeClipboardUri(line);
        if (!decoded) continue;
        try {
          if (!fs.existsSync(decoded)) continue;
        } catch {
          continue;
        }
        fromText.push(decoded);
      }
      return keepLocal(fromText);
    } catch {
      return [];
    }
  }

  /**
   * Report the LOCAL files currently on the OS clipboard so the Files tab can
   * enable Paste and copy them into the directory on screen.
   */
  ipcMain.handle('axle:getClipboardFiles', async () => {
    try {
      return { ok: true, files: await readClipboardFileList() };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, files: [] as string[], error: msg };
    }
  });

  /**
   * Put LOCAL files on the OS clipboard so the Files tab's Copy can be pasted in
   * another application (Explorer/Finder/file manager) and so the same data
   * survives a restart. Remote paths are refused: they have no OS form.
   */
  ipcMain.handle('axle:setClipboardFiles', async (_e, paths: string[]) => {
    try {
      const list = Array.isArray(paths) ? paths : [];
      const locals: string[] = [];
      for (const candidate of list) {
        if (typeof candidate !== 'string' || !candidate) continue;
        const parsed = parsePath(candidate);
        if (parsed.kind === 'remote') continue;
        let exists = false;
        try {
          exists = fs.existsSync(parsed.path);
        } catch {
          exists = false;
        }
        if (!exists) continue;
        if (!locals.includes(parsed.path)) locals.push(parsed.path);
      }
      if (locals.length === 0) {
        return { ok: false, error: 'Only local files can be placed on the system clipboard.' };
      }

      // Build the file URI list once: it is the representation other applications
      // understand best (Explorer/Finder/file managers), and the plain path list
      // doubles as a readable fallback for anything that only reads text.
      const uris = locals.map((localPath) => {
        const slashed = localPath.replace(/\\/g, '/');
        const rooted = /^[a-zA-Z]:\//.test(slashed) || slashed.startsWith('/') ? slashed : '/' + slashed;
        const encoded = rooted
          .split('/')
          // The drive letter (or the leading empty segment of a POSIX path) is
          // left as-is; every other segment is percent-encoded.
          .map((segment, index) => (index <= 1 && /^([a-zA-Z]:)?$/.test(segment) ? segment : encodeURIComponent(segment)))
          .join('/');
        return 'file://' + encoded;
      });
      const uriList = uris.join('\r\n') + '\r\n';
      const plainList = locals.join('\r\n');

      // ONE write commits every representation atomically. The raw CF_HDROP
      // blob (Windows only) is what Explorer actually pastes; the two text
      // formats are what this app's own reader can parse, and they are the only
      // channel available on platforms without a raw-format mapping.
      try {
        const payload: Record<string, string | Blob> = {
          'text/uri-list': uriList,
          'text/plain': plainList
        };
        if (process.platform === 'win32') {
          const BlobCtor = (globalThis as unknown as {
            Blob?: new (parts: unknown[], options?: { type?: string }) => Blob;
          }).Blob;
          if (BlobCtor) {
            const dropMime = osClipboardFormatMime('CF_HDROP');
            payload[dropMime] = new BlobCtor([buildDropFiles(locals)], { type: dropMime });
          }
        }
        await clipboard.write([new ClipboardItem(payload)]);
        return { ok: true };
      } catch {
        // The rich write was refused: plain text still carries the same paths,
        // so this app (and any text consumer) can paste them.
        await clipboard.writeText(plainList);
        return { ok: true };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to set the file clipboard:', msg);
      return { ok: false, error: msg };
    }
  });

  // ---- Persist a 'persistable' chat message as a prompt/skill file ----
  //
  // The renderer's chat log shows hover buttons ('Save' / 'Save as Skill') on
  // messages whose Protocol.signal is 'persistable'. Both open the SAME file
  // name editor used for images and end up here, because the renderer is
  // sandboxed and cannot touch the filesystem.
  //
  //   asSkill = false -> write into the agent's current working directory;
  //   asSkill = true  -> write into `<workingDir>/.axle/skills` (created if missing).
  //
  // LOCAL working dirs are written with fs; ssh:// working dirs are written
  // over the CACHED SFTP session, so saving never opens a new SSH connection.
  // An existing file is never overwritten: the clash is reported back and the
  // renderer keeps the editor open.
  ipcMain.handle(
    'axle:savePromptFile',
    async (
      _e,
      content: string,
      modelName?: string,
      requestedFileName?: string,
      asSkill?: boolean,
      targetDir?: string
    ) => {
      try {
        if (typeof content !== 'string') {
          return { ok: false, error: 'No content provided' };
        }

        // Sanitize the typed name: no directory part, no characters that are
        // illegal on Windows/POSIX, no leading dots, and always a plain name.
        const raw = typeof requestedFileName === 'string' ? requestedFileName.trim() : '';
        if (!raw) {
          return { ok: false, error: 'Please enter a file name.' };
        }
        let fileName = raw.replace(/^.*[\\/]/, '');
        fileName = fileName.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '');
        fileName = fileName.replace(/^\.+/, '').trim();
        if (!fileName) {
          return { ok: false, error: 'Invalid file name.' };
        }

        // Resolve the destination directory: the folder HIGHLIGHTED in the Files
        // tab when the caller supplied one, otherwise the working directory the
        // message belongs to. Both worlds are handled below unchanged, so a
        // highlighted LOCAL folder writes with fs and a highlighted REMOTE folder
        // writes over the cached SFTP session.
        const isSkill = asSkill === true;
        const overrideDir = typeof targetDir === 'string' ? targetDir.trim() : '';
        const workingDirStr = resolveAgent(modelName)?.getCwd() ?? process.cwd();
        const parsed = (overrideDir && !isSkill) ? parsePath(overrideDir) : parsePath(workingDirStr);

        // 'Save as Skill' targets `<workingDir>/.axle/skills`.

        if (parsed.kind === 'remote') {
          const resolved = resolveRemoteTarget(parsed.serverName, modelName);
          if (resolved.error || !resolved.target || !resolved.key) {
            return { ok: false, error: resolved.error || 'Unknown remote server' };
          }
          const baseDir = (parsed.path || '.').replace(/\/+$/, '');
          const dir = isSkill ? `${baseDir}/.axle/skills` : baseDir;
          const fullPath = `${dir}/${fileName}`;

          const sftp = await getRemoteSftp(resolved.target, resolved.key);
          // Create the destination ONLY when it does not exist yet, exactly
          // like the local branch's fs.existsSync guard. sftpMkdirStrict is
          // NON-recursive and therefore REJECTS an existing folder, so calling
          // it unconditionally made every save into an already-present remote
          // folder fail with a bogus 'Cannot create the folder' error.
          try {
            const existing = await sftpTryStat(sftp, dir);
            if (existing) {
              // Exists: it must be a usable directory (fs.statSync guard).
              const isDir =
                typeof existing.isDirectory === 'function'
                  ? existing.isDirectory()
                  : remoteEntryIsDir({ attrs: existing });
              if (!isDir) {
                return {
                  ok: false,
                  error: 'Cannot save: "' + dir + '" exists but is not a folder.'
                };
              }
            } else {
              // Missing: build every absent ancestor, then the leaf. Each mkdir
              // is the STRICT (non-recursive) form so a real failure is still
              // reported instead of being swallowed by the recursive helper.
              const missing: string[] = [];
              let probe = dir;
              while (
                probe &&
                probe !== '/' &&
                probe !== '.' &&
                !(await sftpTryStat(sftp, probe))
              ) {
                missing.unshift(probe);
                const parent = path.posix.dirname(probe);
                if (!parent || parent === probe) break;
                probe = parent;
              }
              for (const seg of missing) {
                await sftpMkdirStrict(sftp, seg);
              }
            }
          } catch (dirErr) {
            const reason = dirErr instanceof Error ? dirErr.message : String(dirErr);
            return {
              ok: false,
              error: 'Cannot create the folder "' + dir + '" on ' +
                parsed.serverName + ': ' + reason + '.'
            };
          }

          // Refuse to overwrite an existing file.
          if (await remoteFileExists(sftp, fullPath)) {
            return { ok: false, error: '"' + fileName + '" already exists in ' + (isSkill ? 'the .axle/skills folder' : 'the working directory') + '.' };
          }

          await sftpWriteFile(sftp, fullPath, content);
          return { ok: true, path: fullPath, fileName };
        }

        // LOCAL working dir.
        const baseDir = parsed.path;
        const dir = isSkill ? path.join(baseDir, '.axle', 'skills') : baseDir;
        const fullPath = path.join(dir, fileName);

        // The resolved path must stay INSIDE the target directory.
        if (path.resolve(path.dirname(fullPath)) !== path.resolve(dir)) {
          return { ok: false, error: 'Invalid file name.' };
        }

        // Create the destination FIRST: <workingDir>/.axle/skills does not
        // exist in a fresh project, and writing into a missing folder would
        // fail with a bare ENOENT the user cannot act on. The creation is
        // recursive (it also creates the .axle parent) and happens BEFORE the
        // overwrite check and the write, so a successful save never depends on
        // the user having made the folder by hand.
        try {
          if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
          }
          // Guard the race and the read-only / permission cases: existsSync
          // can be true for something that is not a usable directory.
          if (!fs.statSync(dir).isDirectory()) {
            return {
              ok: false,
              error: 'Cannot save: "' + dir + '" exists but is not a folder.'
            };
          }
        } catch (dirErr) {
          const code = (dirErr as NodeJS.ErrnoException).code;
          const reason = code === 'EACCES' || code === 'EPERM'
            ? 'permission denied'
            : code === 'ENOSPC'
              ? 'the disk is full'
              : code === 'EROFS'
                ? 'the location is read-only'
                : (dirErr instanceof Error ? dirErr.message : String(dirErr));
          return {
            ok: false,
            error: 'Cannot create the folder "' + dir + '": ' + reason + '.'
          };
        }

        // Refuse to overwrite: a case-insensitive clash with ANY entry in the
        // target directory makes the save fail and nothing is written.
        let clash = false;
        try {
          clash = fs.readdirSync(dir).some((n: string) => n.toLowerCase() === fileName.toLowerCase());
        } catch {
          clash = false;
        }
        if (!clash) {
          try { clash = fs.existsSync(fullPath); } catch { clash = false; }
        }
        if (clash) {
          return { ok: false, error: '"' + fileName + '" already exists in ' + (isSkill ? 'the .axle/skills folder' : 'the working directory') + '.' };
        }

        // 'wx' also covers the race where the file appears just now.
        try {
          fs.writeFileSync(fullPath, content, { encoding: 'utf-8', flag: 'wx' });
        } catch (writeErr) {
          const code = (writeErr as NodeJS.ErrnoException).code;
          if (code === 'EEXIST') {
            return { ok: false, error: '"' + fileName + '" already exists in ' + (isSkill ? 'the .axle/skills folder' : 'the working directory') + '.' };
          }
          throw writeErr;
        }

        return { ok: true, path: fullPath, fileName };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        console.error('[axle] Failed to save prompt file:', msg);
        return { ok: false, error: msg };
      }
    }
  );

  // ---- Image preview (right-click -> 'View') ----
  //
  // The renderer is sandboxed and must not import the shared helpers either
  // (src/common/common.ts pulls in fs and ssh2), so BOTH the whitelist check
  // and the byte read happen here. The whitelist is the shared
  // IMAGE_EXTENSION_MIME_MAP, so the menu and this handler can never disagree.
  // SVG is allowed explicitly: common.ts classifies it as an XML TEXT format
  // (it appears in TEXT_EXTENSION_MIME_MAP, not in the image map) yet it is an
  // image the user expects to preview.
  const IMAGE_VIEW_EXTRA_EXTENSIONS = new Set<string>(['.svg']);

  // MIME type of a previewable image path ('' when the extension is not an
  // image). Only the extension of the path is inspected, so the check works
  // identically for LOCAL files and ssh:// remote paths.
  const imageMimeTypeFor = (ext: string): string => {
    const meta = IMAGE_EXTENSION_MIME_MAP[ext];
    if (meta) return meta.mimeType;
    if (IMAGE_VIEW_EXTRA_EXTENSIONS.has(ext)) {
      return TEXT_EXTENSION_MIME_MAP[ext] || 'image/svg+xml';
    }
    return '';
  };

  // Extension-only TEXT verdict, shared by LOCAL and REMOTE paths so neither
  // needs a connection just to enable the menu item. The same three maps the
  // Edit path uses decide it, so 'View' and 'Edit' agree on what is text.
  const textExtensionViewable = (ext: string): boolean =>
    Boolean(
      CODE_EXTENSION_LANGUAGE_MAP[ext] ||
      TEXT_EXTENSION_MIME_MAP[ext] ||
      PURE_TEXT_EXTENSION_MIME_MAP[ext]
    );

  // Report whether a file may be previewed by the 'View' menu item. TWO kinds
  // of file are viewable now: IMAGES (image viewer) and TEXT files (read-only
  // Monaco). The decision still needs no SSH connection: the extension
  // whitelists answer it for a remote path, so a remote directory can show the
  // enabled/disabled item immediately. A LOCAL file whose extension is not
  // listed is additionally SNIFFED with isProbablyTextFile, so a text file with
  // an unknown or missing extension is viewable too. `kind` tells the renderer
  // which viewer to open.
  ipcMain.handle('axle:canViewFile', async (_e, filePath: string, _modelName?: string) => {
    try {
      if (!filePath) {
        return { viewable: false, kind: '', reason: 'No file selected' };
      }
      const parsed = parsePath(filePath);
      const ext = path.extname(parsed.path).toLowerCase();

      // Images FIRST: SVG lives in TEXT_EXTENSION_MIME_MAP, yet the user
      // expects it to open in the image viewer, not in the text editor.
      if (imageMimeTypeFor(ext)) {
        return { viewable: true, kind: 'image', reason: '' };
      }
      if (textExtensionViewable(ext)) {
        return { viewable: true, kind: 'text', reason: '' };
      }
      // A byte sniff is only possible for a LOCAL path: reading the head of an
      // ssh:// file would open a connection just to paint a context menu.
      if (parsed.kind !== 'remote' && isProbablyTextFile(parsed.path)) {
        return { viewable: true, kind: 'text', reason: '' };
      }

      // REMOTE path whose extension matches NONE of the maps above. Those maps
      // are a whitelist of KNOWN formats, so a perfectly readable text file that
      // simply is not on it - Makefile, .gitignore, README, LICENSE, .npmrc,
      // .editorconfig, .lock, .foo - used to be refused here even though the
      // remote read path serves it without trouble. Offering the item costs
      // nothing up front: the bytes are fetched over the CACHED SFTP session
      // only when 'View' is actually clicked (see axle:readFileRaw), and a file
      // that turns out not to be text reports its own error there instead of
      // silently doing nothing. Formats that are unambiguously binary keep the
      // previous refusal, so an archive or an executable on a server never
      // advertises a text preview; raster images were already handled above.
      if (parsed.kind === 'remote') {
        const binaryExtensions: string[] = [
          '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.tar',
          '.exe', '.dll', '.so', '.dylib', '.bin', '.o', '.a', '.obj',
          '.class', '.jar', '.war', '.pyc', '.pyo', '.wasm',
          '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
          '.ttf', '.otf', '.woff', '.woff2', '.eot',
          '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.avi', '.mov', '.mkv', '.webm',
          '.sqlite', '.db', '.iso', '.img', '.dmg', '.msi', '.deb', '.rpm'
        ];
        if (!binaryExtensions.includes(ext)) {
          return { viewable: true, kind: 'text', reason: '' };
        }
      }
      return { viewable: false, kind: '', reason: 'Not a viewable file' };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to check file previewability:', msg);
      return { viewable: false, kind: '', reason: msg };
    }
  });

  // Read an image file and return its bytes as base64 plus its MIME type, so
  // the renderer can build a data: URI and show it in the preview dialog. LOCAL
  // files are read from disk; ssh:// paths are fetched over the cached SFTP
  // session, mirroring the readFileRaw/writeFileRaw handlers above. Only
  // whitelisted image extensions are served, so this channel can never be used
  // to pull arbitrary binary data into the renderer.
  ipcMain.handle('axle:readImageFile', async (_e, filePath: string, modelName?: string) => {
    try {
      if (!filePath) {
        return { ok: false, error: 'No file selected' };
      }
      const parsed = parsePath(filePath);
      const ext = path.extname(parsed.path).toLowerCase();
      const mimeType = imageMimeTypeFor(ext);
      if (!mimeType) {
        return { ok: false, error: 'Not a viewable image file: ' + (ext || '(no extension)') };
      }

      // Remote (ssh://) image: fetch the bytes over SFTP. The session is the
      // cached one, so previewing does not open a new SSH connection.
      if (parsed.kind === 'remote') {
        const resolved = resolveRemoteTarget(parsed.serverName, modelName);
        if (resolved.error || !resolved.target || !resolved.key) {
          return { ok: false, error: resolved.error || 'Unknown remote server' };
        }
        const sftp = await getRemoteSftp(resolved.target, resolved.key);
        const buffer = await sftpReadFileBuffer(sftp, parsed.path);
        return { ok: true, base64: buffer.toString('base64'), mimeType };
      }

      const buffer = fs.readFileSync(parsed.path);
      return { ok: true, base64: buffer.toString('base64'), mimeType };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to read image file:', msg);
      return { ok: false, error: msg };
    }
  });

  // ---- File search for the view-space path box ----
  //
  // The view-space header shows the ACTIVE file's path; its toggle turns that
  // box into a search field, and every keystroke is turned into a query here.
  //
  // Two engines, one contract:
  //
  //   - LOCAL directories are searched with the shared GNU find port
  //     (src/common/find.ts), the very helper the finder/file-grep skills use.
  //     A bare word is a SUBSTRING match ('abc' also finds '1111abc11111.ts');
  //     a query that already contains regular-expression metacharacters is
  //     compiled exactly as typed, with no conversion and no escaping.
  //   - ssh:// paths run the REMOTE operating system's own bash find over the
  //     cached SSH connection, because the port above only ever sees the local
  //     disk. The pattern is single-quoted so the remote shell cannot expand it.
  //
  // Only regular files are reported: the box exists to open a file, and a
  // directory would only ever fall back to the modal dialogs.
  // 200 matches is a UI ceiling, not a search limit - the walker STOPS once it
  // is reached, so a query whose first hits are rejected by the renderer's
  // accept filter would hide valid matches deeper in the tree. The ceiling is
  // therefore generous, and the renderer SAYS when it was hit.
  const FIND_MAX_RESULTS = 1000;

  /**
   * How a typed query is matched.
   *
   *   'glob'      the query contains glob metacharacters (* ? [), so it is
   *               matched against the file NAME as a glob: "*.ts" selects
   *               every TypeScript file, exactly as typed.
   *   'regex'     no glob metacharacter, but the text does contain a regex-only
   *               metacharacter (. + ( ) { } | ^ $ \\) and compiles. Matched
   *               UNANCHORED and case-insensitively against the path, so
   *               '^src/.*view' keeps working and 'report[0-9]' still matches.
   *   'substring' everything else: a case-insensitive substring of the NAME,
   *               so 'abc' also finds '1111abc11111.ts'.
   *
   * The previous test sent ANY query containing a metacharacter down the
   * ANCHORED full-path regex route, which turned '*.ts' into an invalid
   * pattern and matched 'report (1).ts' against the whole path - both came
   * back empty with no explanation.
   */
  type QueryKind = 'glob' | 'regex' | 'substring';

  const GLOB_META = /[*?[]/;
  const REGEX_ONLY_META = /[.+(){}|^$\\]/;

  const classifyQuery = (query: string): QueryKind => {
    if (GLOB_META.test(query)) return 'glob';
    if (!REGEX_ONLY_META.test(query)) return 'substring';
    try {
      new RegExp(query);
      return 'regex';
    } catch (err) {
      // An unbalanced bracket is literal text to the user, not a pattern.
      return 'substring';
    }
  };

  // Quote one word for a POSIX shell, exactly like axle:listRemoteDir above:
  // wrap in single quotes and close/reopen around every embedded quote.
  const quoteShellWord = (word: string): string => "'" + word.replace(/'/g, "'\\''") + "'";

  ipcMain.handle('axle:findFiles', async (_e, basePath: string, query: string, modelName?: string) => {
    try {
      const text = typeof query === 'string' ? query : '';
      if (!basePath) {
        return { ok: false, error: 'No directory to search' };
      }
      // An empty box is not a search: report no matches instead of walking the
      // whole tree once per deleted character.
      if (!text) {
        return { ok: true, paths: [] };
      }

      const parsed = parsePath(basePath);
      const kind = classifyQuery(text);

      // Remote (ssh://) directory.
      //
      // The .gitignore files that matter here live on the REMOTE host, so the
      // remote `git` itself is asked what it would keep instead of walking the
      // tree and filtering afterwards:
      //
      //   git rev-parse --show-toplevel   is this directory inside a work tree?
      //   git ls-files --cached --others --exclude-standard -z
      //                                   tracked + untracked-but-not-ignored
      //                                   files, every nested .gitignore (plus
      //                                   .git/info/exclude and the global
      //                                   excludes file) already applied
      //
      // When the probe fails - no git on the host, not a repository, or git
      // >= 2.35 refusing a repository owned by another user - the plain `find`
      // used before is kept, so an unusual remote is never worse off. Both
      // listings announce themselves with a marker line, so ONE round trip is
      // enough to learn which shape came back; the text matching then happens
      // here in the main process with the same rules the local engine applies.
      //
      // -iname/-iregex keep the fallback match case-insensitive, exactly like
      // the local engine, and -regextype posix-extended is what lets a raw
      // regular expression be used as typed.
      if (parsed.kind === 'remote') {
        const resolved = resolveRemoteTarget(parsed.serverName, modelName);
        if (resolved.error || !resolved.target) {
          return { ok: false, error: resolved.error || 'Unknown remote server' };
        }
        const dir = parsed.path || '.';
        // Every record of the remote listing is a NUL-terminated token, so file
        // names with spaces or newlines survive the trip untouched:
        //
        //   AXLE_ROOT <path>           absolute path of the search root (pwd -P)
        //   AXLE_GIT                   this directory is inside a repository; the
        //                              tokens that follow are its `git ls-files`
        //                              entries (every .gitignore already applied)
        //   AXLE_IGNORE <text>         the root working directory's .gitignore
        //   AXLE_SUB_IGNORE <dir> <text>
        //                              the .gitignore of one IMMEDIATE secondary
        //                              directory that is a git repository
        //   AXLE_FILES                 the plain find listing that follows
        //
        // The non-repository case (a workspace holding several projects) cannot
        // lean on git for the whole tree: it asks for the root's .gitignore plus
        // the .gitignore of every secondary directory that IS a git repository
        // (the same immediate-child '.git' probe remoteGitScan and gitView use)
        // and the find listing is filtered HERE with the shared engine, so the
        // local and the remote search end up agreeing on every pattern.
        // The MARK_* record names live at module scope, next to the parser that
        // reads them (parseRemoteListing), so the listing format has one owner.

        // cd first so a missing directory is reported (as before) instead of
        // silently producing an empty list. printf's \0 is what keeps the
        // record boundaries unambiguous, and -print0 does the same for paths.
        // A printf format that ends in a NUL byte, quoted for the shell: an
        // unquoted \0 would have its backslash eaten by the parser, and the
        // separator would come out as the letter '0' instead of a NUL.
        const nulFormat = (text: string): string => quoteShellWord(text + '\\0');

        const remoteCmd = [
          'cd ' + quoteShellWord(dir) + ' 2>/dev/null || { printf ' + nulFormat(MARK_MISSING) + '; exit 0; }',
          'printf ' + quoteShellWord(MARK_ROOT + '\\0%s\\0') + ' "$(pwd -P)"',
          'if git rev-parse --show-toplevel >/dev/null 2>&1; then',
            'printf ' + nulFormat(MARK_GIT) + ';',
            'git ls-files --cached --others --exclude-standard -z;',
            'exit 0;',
          'fi',
          'printf ' + nulFormat(MARK_IGNORE) + ';',
          'if [ -f .gitignore ]; then cat .gitignore; fi;',
          "printf '\\0';",
          'find . -mindepth 2 -maxdepth 2 -name .git 2>/dev/null | while IFS= read -r gitmark; do',
            'sub="${gitmark#./}";',
            'sub="${sub%/.git}";',
            'if [ -z "$sub" ]; then continue; fi;',
            'case "$sub" in */*) continue ;; esac;',
            'if [ -f "$sub/.gitignore" ]; then',
              'printf ' + quoteShellWord(MARK_SUB_IGNORE + '\\0%s\\0') + ' "$sub";',
              'cat "$sub/.gitignore";',
              "printf '\\0';",
            'fi;',
          'done;',
          'printf ' + nulFormat(MARK_FILES) + ';',
          // -prune on every '.git' directory: the repository metadata is never
          // offered (and never walked - a real project's .git holds tens of
          // thousands of objects), which is what the local search does too.
          "find . -path './.git' -prune -o -path '*/.git' -prune -o -type f -print0",
        ].join('\n');

        // ONE round trip per remote directory per app SESSION. The listing is
        // cached by SSH target AND directory, so the `git ls-files` call (or,
        // outside a repository, the find walk plus the .gitignore of every
        // immediate secondary repository) happens on the first search into a
        // directory and every later keystroke reuses the parsed result - which
        // is what makes typing in the box cheap. A request already in flight is
        // awaited rather than starting a second one.
        const prefix = 'ssh://' + parsed.serverName;
        const cacheKey =
          (resolved.key || buildSshCacheKey(resolved.target)) + '|' + (parsed.path || '.');
        let listing = remoteListingCache.get(cacheKey);
        if (!listing) {
          const inFlight = remoteListingInFlight.get(cacheKey);
          listing = inFlight
            ? await inFlight
            : await fetchRemoteListing(cacheKey, resolved.target, remoteCmd);
        }

        if (listing.missing) {
          return {
            ok: false,
            error: 'Cannot search ' + parsed.path + ' on ' + parsed.serverName +
              ': the directory is missing or unreadable.'
          };
        }

        const gitMode = listing.gitMode;
        const gitEntries = listing.gitEntries;
        const ignoreSources = listing.ignoreSources;
        const findEntries = listing.findEntries;
        let rootAbs = listing.rootAbs;
        if (!rootAbs) {
          // pwd -P failed for some reason: fall back to the requested path.
          const baseDir = (parsed.path || '').replace(/\/+$/, '');
          rootAbs = baseDir.charAt(0) === '/' ? baseDir : '/' + baseDir;
        }

        // One matcher shape for both listings: a basename glob/substring, or an
        // UNANCHORED case-insensitive regex over the remote path, exactly as
        // the local engine applies them.
        let regex: RegExp | null = null;
        if (kind === 'regex') {
          try {
            regex = new RegExp(text, 'i');
          } catch (err) {
            regex = null;
          }
        }
        const matchesQuery = (remotePath: string): boolean => {
          if (kind === 'glob' || kind === 'substring') {
            return matchesNamePattern(path.posix.basename(remotePath), text, kind, true);
          }
          if (regex) {
            return regex.test(remotePath);
          }
          return false;
        };

        const found: string[] = [];
        if (gitMode) {
          // The git listing: paths are already filtered by .gitignore, so only
          // the query match is left to apply.
          for (let i = 0; i < gitEntries.length && found.length < FIND_MAX_RESULTS; i++) {
            const rel = gitEntries[i];
            if (!matchesQuery(rootAbs + '/' + rel)) {
              continue;
            }
            found.push(prefix + joinPosix(rootAbs, rel));
          }
        } else {
          // The find listing is filtered HERE: the root working directory's
          // .gitignore covers the whole search, and each secondary repository's
          // .gitignore covers its own subtree - exactly what
          // createContentGitIgnoreFilter evaluates.
          const filter = createContentGitIgnoreFilter(rootAbs, ignoreSources);
          for (let i = 0; i < findEntries.length && found.length < FIND_MAX_RESULTS; i++) {
            const entry = findEntries[i];
            const abs = entry.charAt(0) === '/' ? entry : joinPosix(rootAbs, entry);
            if (filter.isIgnored(abs, false)) {
              continue;
            }
            if (!matchesQuery(abs)) {
              continue;
            }
            found.push(prefix + abs);
          }
        }
        return { ok: true, paths: found, truncated: found.length >= FIND_MAX_RESULTS };
      }

      // LOCAL directory: search it with the shared find port. When the active
      // tab points AT a file, its directory is what gets searched.
      let root = parsed.path;
      try {
        if (fs.statSync(root).isFile()) {
          root = path.dirname(root);
        }
      } catch (err) {
        // A vanished path is not fatal: search the path as given.
      }

      // The LOCAL project's .gitignore files decide what this box may offer:
      // node_modules/, dist/, .webpack/ and everything else the project ignores
      // is pruned before the walk descends into it. The chain is rooted at the
      // enclosing git repository, so searching a subdirectory still honours the
      // root .gitignore; outside a repository the search root is the base and
      // its own .gitignore is still respected when there is one. The predicate
      // is applied to entries BELOW the search root only - the root itself is
      // what the user asked to search.
      const ignoreFilter = createGitIgnoreFilter(root);

      // ONE engine, THREE patterns. A glob tests the file NAME as a glob and a
      // plain word as a case-insensitive substring of that name; only a real
      // regular expression is applied to the path, and UNANCHORED so '^src/'
      // and 'report[0-9]' keep working.
      const common = {
        paths: root,
        type: 'f',
        maxResults: FIND_MAX_RESULTS,
        ignoreEntry: (entryPath: string, isDirectory: boolean): boolean =>
          ignoreFilter.isIgnored(entryPath, isDirectory),
      };
      const result = kind === 'regex'
        ? await findFiles(Object.assign({}, common, { iregex: '.*' + text + '.*' }))
        : await findFiles(Object.assign({}, common, { iname: text, nameMatchMode: kind }));

      const paths: string[] = [];
      for (let i = 0; i < result.entries.length; i++) {
        paths.push(result.entries[i].path);
      }
      if (paths.length === 0) {
        try {
          fs.statSync(root);
        } catch (statErr) {
          return {
            ok: false,
            error: 'Cannot search ' + root + ': the directory is missing or unreadable.'
          };
        }
      }
      return { ok: true, paths, truncated: paths.length >= FIND_MAX_RESULTS };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error('[axle] Failed to find files:', msg);
      return { ok: false, error: msg };
    }
  });

  // ---- Log viewer (tail -f) ----
  //
  // The renderer is sandboxed (contextIsolation: true, nodeIntegration: false)
  // and therefore cannot touch the filesystem. The tail -f implementation in
  // src/core/tail.ts is hosted HERE, in the main process, and the log content is
  // streamed to the renderer over the 'axle:logData' channel. The log file path
  // comes from the `logger` singleton (src/core/logger.ts).
  let logTail: Tail | null = null;
  // The conduit that carries the tail's UI-facing events to the renderer.
  let logConduitRef: QueuedConduit | null = null;

  // Absolute path of the log file currently written by the logger,
  // e.g. <cwd>/.logs/2026-09-22-axle.log
  ipcMain.handle('axle:getLogPath', (): string => logger.logFilePath);

  // Start (or restart) tailing the application log. The ENTIRE file is emitted
  // first, then every appended chunk is pushed to the renderer as it happens.
  //
  // The Tail forwards its events through a QueuedConduit (attached via
  // setConduit) rather than wiring tail.on(...) straight to the renderer. The
  // conduit's subscriber stamps each Protocol message as { type, data } on the
  // 'axle:logData' channel, preserving the renderer contract.
  ipcMain.handle('axle:startLogTail', async (): Promise<string> => {
    // Cancel any previous follower before starting a new one.
    if (logTail) {
      await logTail.stop();
      logTail = null;
    }
    if (logConduitRef) {
      logConduitRef.stop();
      logConduitRef = null;
    }


    // Route the tail's events to the renderer through a QueuedConduit.
    const logConduit = new QueuedConduit();
    logConduit.subscribe(async (msg: Protocol): Promise<void> => {
      win?.webContents.send('axle:logData', { type: msg.message, data: msg.content });
    });
    logConduit.start();
    logConduitRef = logConduit;
    const tail = new Tail(logger.logFilePath, logConduit, { follow: true, usePolling: true });
    logTail = tail;

    try {
      await tail.start();
    } catch (error) {
      console.error('[axle] Failed to start log tail:', error);
    }

    return logger.logFilePath;
  });

  // Stop tailing the log and release the file watcher + conduit.
  ipcMain.handle('axle:stopLogTail', async (): Promise<boolean> => {
    if (logTail) {
      await logTail.stop();
      logTail = null;
    }
    if (logConduitRef) {
      logConduitRef.stop();
      logConduitRef = null;
    }
    return true;
  });

  // ---- Embedded command line ----
  //
  // The command line shown in the view space is run HERE, not in the renderer:
  // the renderer is sandboxed (contextIsolation, no nodeIntegration) so it
  // cannot spawn a process. src/cmdSession.ts owns the children and pushes
  // their output over 'axle:cmdData'; src/cmdPane.ts is the xterm.js frontend.
  //
  // Everything runs on PIPES rather than a pseudo-terminal, which is the whole
  // reason the feature ships through `npx open-axle` without a native addon:
  // node-pty is built against one NODE_MODULE_VERSION, and an npx install runs
  // with --ignore-scripts, so no rebuild could ever happen on the consumer's
  // machine. See the header of src/cmdSession.ts for the full reasoning.
  //
  // The manager is created once and its events are fanned out to the window
  // that asked for them, exactly like the log tail above. Killing every session
  // when the process exits keeps a build from outliving the app.
  const cmdSessions = new CmdSessionManager(
    (event: CmdDataEvent): void => {
      if (win && !win.isDestroyed()) {
        win.webContents.send('axle:cmdData', event);
      }
    },
    // REMOTE working directories: an ssh://<server>/<path> cwd is resolved
    // here, against the model's OWN ssh skill config, and the command line then
    // runs on that host over the same cached SSH connection the Files tab uses.
    // Reusing resolveRemoteTarget keeps one definition of "who is <server>".
    (serverName: string, modelName?: string) => resolveRemoteTarget(serverName, modelName)
  );
  process.on('exit', () => cmdSessions.stopAll());

  // Open a command session in the caller's working directory.
  //
  // A LOCAL path starts a shell on this machine (pipes, no pty). An `ssh://`
  // path starts bash ON THE HOST over SSH, resolved through the model's skill
  // configuration - which is why the model name travels with the request. A
  // directory that cannot be resolved or connected is reported as a plain
  // error the pane prints.
  ipcMain.handle('axle:cmdStart', (_e, cwd?: string, modelName?: string) =>
    cmdSessions.start(cwd, modelName)
  );

  // Submit one command line, or - with appendInput - write it to the stdin of
  // the command that is already running (an empty string is Enter). The output
  // arrives asynchronously over 'axle:cmdData'; this only reports acceptance.
  ipcMain.handle(
    'axle:cmdRun',
    (_e, sessionId: string, line: string, appendInput?: boolean) =>
      cmdSessions.run(sessionId, line, appendInput === true)
  );

  // Ctrl+C: SIGINT to the running command's process group, so a build's whole
  // process tree stops rather than only the shell's direct child.
  ipcMain.handle('axle:cmdInterrupt', (_e, sessionId: string) => cmdSessions.interrupt(sessionId));

  // Tab completion. The renderer sends the whole line plus the caret because
  // only this process can read PATH and the remote host; the reply names the
  // range to replace so the pane does not re-derive where the word began.
  ipcMain.handle('axle:cmdComplete', (_e, sessionId: string, line: string, cursor?: number) =>
    cmdSessions.complete(sessionId, line, cursor)
  );

  // Leaving the cmd view releases its session (and whatever it is running).
  ipcMain.handle('axle:cmdStop', (_e, sessionId: string): boolean => cmdSessions.stop(sessionId));

  // Persist the working directory for a model and update its agent if alive.
  ipcMain.handle('axle:setWorkingDir', (_e, dir: string, modelName: string) => {
    try {
      const cfg = new LlmConfig();
      const ok = cfg.setWorkingDir(modelName, dir);
      // Switching the working directory (the Change button) starts a new
      // context: the cached remote listings from the previous one are dropped so
      // the next quick search re-reads the tree and its .gitignore rules.
      if (ok) {
        clearRemoteListingCache();
      }
      return ok;
    } catch {
      return false;
    }
  });

  // List the stored session summaries of a model for the right-dock 'Sessions'
  // tab. Reading only needs the model name, so no agent is created when none
  // exists yet: an empty list is returned instead.
  ipcMain.handle('axle:getAllSessions', (_e, modelName?: string, currentFile?: string) => {
    const agent = resolveAgent(modelName);
    return agent ? agent.getAllSessions(currentFile) : [];
  });

  // Read ONE stored session of a model by its id, for the 'Sessions' tab's
  // expand button. The read is pure: it neither switches the live session nor
  // writes to the store. `fromFile` names the store a listing reported, so a
  // session listed from an archive stays readable. The outcome is wrapped in
  // { ok, session } / { ok: false, error } so a broken record surfaces as a
  // message in the row instead of an unhandled rejection in the renderer.
  ipcMain.handle('axle:readSession', (_e, modelName: string | undefined, sessionId: string, fromFile?: string) => {
    const agent = resolveAgent(modelName);
    if (!agent) {
      return { ok: false, error: 'No agent is available for this model.' };
    }
    try {
      const session = agent.readSession(sessionId, fromFile);
      if (!session) {
        return { ok: false, error: 'The session was not found in the store.' };
      }
      return { ok: true, session: session };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: reason };
    }
  });

  // Switch a model's agent to ONE stored session and seed the model's history
  // from it, for the 'Sessions' tab's load button. Unlike the read above this
  // DOES change the live conversation: the session is flushed first, then
  // replaced by the stored one under a new id, and its turns are replayed into
  // the model's history (requests and responses only).
  ipcMain.handle('axle:loadSession', (_e, modelName: string | undefined, sessionId: string) => {
    const agent = resolveAgent(modelName);
    if (!agent) {
      return { ok: false, error: 'No agent is available for this model.' };
    }
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { ok: false, error: 'No session id was provided.' };
    }
    try {
      if (!agent.loadSession(sessionId.trim())) {
        return { ok: false, error: 'The session was not found in the store.' };
      }
      return { ok: true };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, error: reason };
    }
  });
}

/**
 * Resolve an agent by model name.
 *
 * When a SPECIFIC model name is provided we NEVER fall back to another model's
 * agent: doing so would route one tab's actions (Get Skills / Reload / Clear /
 * Send) to a different tab. If the requested agent is missing but the model
 * exists and is active, we lazily create it so its tab keeps working. Only when
 * NO name is provided do we fall back to the first available agent.
 */
function resolveAgent(modelName?: string): AxleAgent | undefined {
  if (modelName) {
    let agent = agents.get(modelName);
    if (!agent) {
      // Lazily create the agent for an active model that has none yet.
      try {
        const cfg = new LlmConfig();
        const m = cfg.getModel(modelName);
        if (m && m.active !== false) {
          agent = createAgentFor(m);
          agents.set(modelName, agent);
        }
      } catch (error) {
        console.error('[axle] Failed to lazily create agent for', modelName, error);
      }
    }
    return agent;
  }
  // If no name given, fall back to the first available agent.
  return agents.values().next().value as AxleAgent | undefined;
}

process.on('uncaughtException', (err) => {
  console.error('[axle] uncaughtException', err);
});

app.whenReady().then(() => {
  // macOS ignores the BrowserWindow `icon` option: the Dock always shows the
  // .app bundle icon. In a packaged build that icon comes from
  // build/app-icon.icns (packagerConfig.icon), but under `npm start` the
  // bundle is Electron's own, so set the Dock icon explicitly to keep dev
  // builds visually consistent with the packaged app.
  if (process.platform === 'darwin' && app.dock) {
    try {
      app.dock.setIcon(getAppIconPath());
    } catch (error) {
      console.warn('[axle] Failed to set the Dock icon:', error);
    }
  }

  // ---- Remove the application menu bar ----
  // The default Electron menu (File / Edit / View / Window / Help) is what put
  // the strip at the top of the window. It is dropped here so no menu bar is
  // ever drawn -- except where dropping it would take real functionality with
  // it:
  //
  //   - macOS keeps a MINIMAL menu. Its menu bar lives at the top of the
  //     SCREEN and cannot be hidden, and the app/edit/view roles are what carry
  //     Cmd+Q, Cmd+H, Cmd+C/Cmd+V and the window commands; removing them would
  //     leave the app with no Quit shortcut at all.
  //   - Windows/Linux in DEVELOPMENT keep only the View role, so Reload and
  //     Toggle DevTools stay reachable while autoHideMenuBar (set in
  //     createWindow) keeps the strip itself invisible -- Alt reveals it.
  //   - Windows/Linux when PACKAGED have no menu at all.
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }])
    );
  } else if (app.isPackaged) {
    Menu.setApplicationMenu(null);
  } else {
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ role: 'viewMenu' }]));
  }

  createWindow();
  initAgents();
  registerIpc();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Ensure every directory watcher opened by the 'Files' tab is released when the
// application quits (also covers macOS, where window-all-closed does not quit).
// Set once every agent session has been flushed to disk. Guards all of the
// exit paths below (Electron quit, signals, process exit) so the cleanup runs
// exactly once and can never be re-entered.
let isCleaningUp = false;

/**
 * Flush every agent's session to disk before the process terminates.
 *
 * AxleAgent.clear() is synchronous: it flushes the agent's session and resets
 * its conversation history. Each call is isolated in try/catch so one failing
 * agent can never block the others or the exit itself.
 */
function flushAgents(): void {
	if (isCleaningUp) {
		return;
	}
	isCleaningUp = true;
	for (const agent of agents.values()) {
		try {
			agent.clear();
		} catch (error) {
			console.error('[axle] Failed to flush the agent session on exit:', error);
		}
	}
}

// Flush the agent sessions when the process is terminated from a terminal
// (Ctrl+C / SIGINT, kill / SIGTERM). The signal is re-raised through the
// conventional exit code so callers still observe a signal-terminated run.
process.on('SIGINT', () => {
	flushAgents();
	process.exit(130);
});

process.on('SIGTERM', () => {
	flushAgents();
	process.exit(143);
});

// Last-resort fallback for any other termination. 'exit' handlers cannot await
// anything, but clear() is synchronous so the sessions still reach the disk.
process.on('exit', () => {
	flushAgents();
});

app.on('before-quit', (event) => {
	// Cancel the first quit, flush the sessions, then quit again: the second
	// pass sees isCleaningUp set and is allowed to proceed.
	if (!isCleaningUp) {
		event.preventDefault();
		flushAgents();
		app.quit();
	}

  stopAllDirWatchers();
});
