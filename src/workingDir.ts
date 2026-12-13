// Folder-selection ("Change Dir") dialog, extracted from renderer.ts.
//
// This module builds the promise-based directory picker used by the
// 'Change Dir' button. It is fully independent of the workspace and returns
// the selected path (or null when cancelled). Styling comes from
// workingDir.css; the window.axle bridge typings are declared globally in
// renderer.ts.

import { WorkingDir, WorkingDirHistory, WorkingDirHistoryEntry } from "./common/common";

/**
 * A remote server entry discovered from the 'ssh' / 'scp' skills in
 * .skill.config. Mirrors the RemoteServer interface in src/core/executor.ts.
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
 * Standalone, promise-based directory picker dialog. It is fully independent
 * of the workspace and returns the selected path (or null when cancelled).
 */
export function openFolderChooser(modelName: string): Promise<string | null> {
  // Remove any existing overlay/dialog.
  const existingOverlay = document.querySelector('.dir-modal-overlay');
  if (existingOverlay) existingOverlay.remove();
  const existingDialog = document.querySelector('.dir-dialog');
  if (existingDialog) existingDialog.remove();

  // Full-screen backdrop that turns the dialog into a true modal. All visual
  // styling (position, sizing, colors, layout) is provided by the matching
  // classes in workingDir.css; no inline styles are set here so the stylesheet
  // has full control over the dialog's appearance.
  const overlay = document.createElement('div');
  overlay.className = 'dir-modal-overlay';

  const dialog = document.createElement('div');
  dialog.className = 'dir-dialog';

  const header = document.createElement('div');
  header.className = 'dir-dialog-header';

  const title = document.createElement('span');
  title.textContent = 'Choose a folder';

  const closeBtn = document.createElement('button');
  closeBtn.textContent = '×';
  closeBtn.className = 'dir-dialog-close';

  header.appendChild(title);
  header.appendChild(closeBtn);

  // ---- Tab bar: 'Local' (existing browser) | 'Remote' (server picker) ----
  const tabBarEl = document.createElement('div');
  tabBarEl.className = 'dir-dialog-tabs';

  const localTab = document.createElement('button');
  localTab.type = 'button';
  localTab.className = 'dir-dialog-tab active';
  localTab.textContent = 'Local';

  const remoteTab = document.createElement('button');
  remoteTab.type = 'button';
  remoteTab.className = 'dir-dialog-tab';
  remoteTab.textContent = 'Remote';

  tabBarEl.appendChild(localTab);
  tabBarEl.appendChild(remoteTab);
  header.appendChild(tabBarEl);

  const dialogBody = document.createElement('div');
  dialogBody.className = 'dir-dialog-body';

  // History drop-down state, declared BEFORE the panes are built: buildPathRow()
  // runs during the construction below and pushes its menu closers into
  // closeHistoryMenus, so these must already be initialised here. Declaring
  // them further down (next to the helpers that use them, or beside
  // `currentPath`) would leave them in the temporal dead zone at the moment the
  // first buildPathRow() call runs, throwing a ReferenceError every time the
  // dialog opens.
  let historyPromise: Promise<WorkingDirHistory> | null = null;
  const closeHistoryMenus: Array<() => void> = [];

  // ---- 'Local' pane: the original directory browser ----
  const localPane = document.createElement('div');
  localPane.className = 'dir-dialog-pane dir-dialog-pane-local';

  // The path is shown in a READ-ONLY input so the user can see (and copy) it
  // but never type it: a directory is chosen either from the list below or
  // from the history drop-down, and the value is always driven by the code.
  const pathLabel = document.createElement('input');
  pathLabel.type = 'text';
  pathLabel.className = 'dir-dialog-path';
  pathLabel.readOnly = true;
  pathLabel.title = 'Use the \u25be button to pick a directory from the history';
  buildPathRow(localPane, pathLabel, 'local');

  const list = document.createElement('div');
  list.className = 'dir-dialog-list';
  localPane.appendChild(list);

  dialogBody.appendChild(localPane);

  // ---- 'Remote' pane: pick a configured remote server (ssh/scp skills) ----
  const remotePane = document.createElement('div');
  remotePane.className = 'dir-dialog-pane dir-dialog-pane-remote hidden';

  const remoteLabel = document.createElement('div');
  remoteLabel.className = 'dir-dialog-remote-label';
  remoteLabel.textContent = 'Select a remote server:';
  remotePane.appendChild(remoteLabel);

  const remoteSelect = document.createElement('select');
  remoteSelect.className = 'dir-dialog-remote-select';
  remotePane.appendChild(remoteSelect);

  const remoteHint = document.createElement('div');
  remoteHint.className = 'dir-dialog-remote-hint';
  remoteHint.textContent = 'Servers are loaded from the \'ssh\' and \'scp\' skills in .skill.config.';
  remotePane.appendChild(remoteHint);

  // Remote path label + directory list, mirroring the local pane. The list is
  // populated over SSH via window.axle.listRemoteDir once a server is chosen.
  // Same read-only input treatment for the remote pane: the remote path is
  // driven by the directory browser / history drop-down, never typed by hand.
  const remotePathLabel = document.createElement('input');
  remotePathLabel.type = 'text';
  remotePathLabel.className = 'dir-dialog-path';
  remotePathLabel.readOnly = true;
  remotePathLabel.title = 'Use the \u25be button to pick a directory from the history';
  buildPathRow(remotePane, remotePathLabel, 'remote');

  const remoteList = document.createElement('div');
  remoteList.className = 'dir-dialog-list';
  remotePane.appendChild(remoteList);

  dialogBody.appendChild(remotePane);

  // ---- History drop-down (per model; local and remote kept separate) ----
  // `historyPromise` and `closeHistoryMenus` are declared above, BEFORE the
  // panes were built (buildPathRow pushes its menu closers into the latter),
  // so this block only holds the helpers that use them.
  dialogBody.addEventListener('click', () => {
    for (const close of closeHistoryMenus) {
      close();
    }
  });

  function loadHistory(): Promise<WorkingDirHistory> {
    if (!historyPromise) {
      historyPromise = window.axle.getWorkingDirHistory(modelName).catch((e) => {
        console.error('Failed to load working dir history:', e);
        return { local: [], remote: [] } as WorkingDirHistory;
      });
    }
    return historyPromise;
  }

  // 'ssh://server/path' -> { serverName, path }. Mirrors parsePath in the main
  // process: collapse duplicate slashes and strip a trailing one.
  function parseRemoteDir(dir: string): { serverName: string; path: string } | null {
    const match = /^ssh:\/\/([^/]+)(\/.*)?$/i.exec(dir.trim());
    if (!match) {
      return null;
    }
    const serverName = match[1].trim();
    if (!serverName) {
      return null;
    }
    let remotePath = (match[2] ?? '/').replace(/\/{2,}/g, '/');
    if (remotePath.length > 1 && remotePath.endsWith('/')) {
      remotePath = remotePath.slice(0, -1);
    }
    if (!remotePath.startsWith('/')) {
      remotePath = '/' + remotePath;
    }
    return { serverName, path: remotePath };
  }

  /**
   * Wraps a 'dir-dialog-path' input in a row with a history drop-down button
   * and its (initially hidden) menu. `mode` selects which history list the
   * menu shows, so the Local pane lists local dirs and the Remote pane lists
   * ssh:// dirs.
   */
  function buildPathRow(container: HTMLElement, label: HTMLElement, mode: 'local' | 'remote'): void {
    const row = document.createElement('div');
    row.className = 'dir-dialog-path-row';

    const historyBtn = document.createElement('button');
    historyBtn.type = 'button';
    historyBtn.className = 'dir-dialog-history-btn';
    historyBtn.textContent = '\u25be';
    historyBtn.title = 'Pick a directory from the history';
    historyBtn.setAttribute('aria-haspopup', 'menu');
    historyBtn.setAttribute('aria-expanded', 'false');

    const menu = document.createElement('div');
    menu.className = 'dir-dialog-history-menu hidden';
    menu.setAttribute('role', 'menu');

    const closeMenu = (): void => {
      menu.classList.add('hidden');
      historyBtn.setAttribute('aria-expanded', 'false');
    };
    closeHistoryMenus.push(closeMenu);

    const toggleMenu = (): void => {
      if (!menu.classList.contains('hidden')) {
        closeMenu();
        return;
      }
      void openMenu();
    };

    const pick = async (entry: WorkingDirHistoryEntry): Promise<void> => {
      closeMenu();
      if (mode === 'remote') {
        const parsed = parseRemoteDir(entry.dir);
        if (!parsed) {
          return;
        }
        // Switch to the Remote tab, make sure the server is selectable (it may
        // have been removed from .skill.config since it was recorded), then
        // browse the recorded path. The user still confirms with 'Select this
        // folder', so picking from history never changes the model by itself.
        showTab('remote');
        await loadRemoteServers();
        const hasOption = Array.from(remoteSelect.options).some((o) => o.value === parsed.serverName);
        if (!hasOption) {
          const opt = document.createElement('option');
          opt.value = parsed.serverName;
          opt.textContent = parsed.serverName;
          remoteSelect.appendChild(opt);
        }
        remoteSelect.disabled = false;
        remoteSelect.value = parsed.serverName;
        await loadRemoteDir(parsed.path);
        return;
      }
      showTab('local');
      await loadDir(entry.dir);
    };

    const openMenu = async (): Promise<void> => {
      const history = await loadHistory();
      const entries = mode === 'remote' ? history.remote : history.local;
      menu.innerHTML = '';
      if (entries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'dir-dialog-history-empty';
        empty.textContent =
          mode === 'remote' ? 'No remote directories yet.' : 'No local directories yet.';
        menu.appendChild(empty);
      } else {
        for (const entry of entries) {
          const item = document.createElement('button');
          item.type = 'button';
          item.className = 'dir-dialog-history-item';
          item.setAttribute('role', 'menuitem');
          item.textContent = entry.dir;
          item.title = entry.dir;
          item.addEventListener('click', (ev: MouseEvent) => {
            ev.stopPropagation();
            void pick(entry);
          });
          menu.appendChild(item);
        }
      }
      menu.classList.remove('hidden');
      historyBtn.setAttribute('aria-expanded', 'true');
    };

    historyBtn.addEventListener('click', (ev: MouseEvent) => {
      ev.stopPropagation();
      toggleMenu();
    });

    // The read-only path input is a second, larger target for the same menu.
    label.addEventListener('click', (ev: MouseEvent) => {
      ev.stopPropagation();
      toggleMenu();
    });

    row.appendChild(label);
    row.appendChild(historyBtn);
    row.appendChild(menu);
    container.appendChild(row);
  }

  const footer = document.createElement('div');
  footer.className = 'dir-dialog-footer';

  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Cancel';
  const selectBtn = document.createElement('button');
  selectBtn.textContent = 'Select this folder';
  selectBtn.className = 'primary';

  footer.appendChild(cancelBtn);
  footer.appendChild(selectBtn);

  dialog.appendChild(header);
  dialog.appendChild(dialogBody);
  dialog.appendChild(footer);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);

  let currentPath = '';

  // ---- Tab state + switching ----
  // activeTab tracks which tab ('local' | 'remote') drives the footer action.
  let activeTab: 'local' | 'remote' = 'local';
  let remoteServersLoaded = false;
  // In-flight cache for the remote-server list so concurrent callers (the tab
  // click and the dialog-open initialization) share ONE fetch instead of
  // clearing and repopulating the drop-down twice.
  let remoteServersPromise: Promise<void> | null = null;

  function showTab(tab: 'local' | 'remote'): void {
    activeTab = tab;
    const isLocal = tab === 'local';

    // Visibility is toggled via the 'hidden' class so workingDir.css controls
    // the pane layout; no inline display values are set here.
    localPane.classList.toggle('hidden', !isLocal);
    remotePane.classList.toggle('hidden', isLocal);

    localTab.classList.toggle('active', isLocal);
    remoteTab.classList.toggle('active', !isLocal);

    // Lazily load the remote servers the first time the Remote tab is opened.
    if (!isLocal && !remoteServersLoaded) {
      loadRemoteServers();
    }
  }

  // Load (once) the configured remote servers into the drop-down. Reuses an
  // in-flight promise so concurrent callers do not repopulate the list twice.
  function loadRemoteServers(): Promise<void> {
    if (remoteServersLoaded) {
      return Promise.resolve();
    }
    if (!remoteServersPromise) {
      remoteServersPromise = doLoadRemoteServers().finally(() => {
        // Allow a retry on failure; on success `remoteServersLoaded` is true
        // and the guard above short-circuits future calls.
        remoteServersPromise = null;
      });
    }
    return remoteServersPromise;
  }

  async function doLoadRemoteServers(): Promise<void> {
    remoteSelect.innerHTML = '';

    let servers: RemoteServer[] = [];
    try {
      servers = await window.axle.getRemoteServers();
      remoteServersLoaded = true;
    } catch (e) {
      console.error('Failed to load remote servers:', e);
      remoteServersLoaded = false;
      servers = [];
    }

    if (servers.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(no remote servers configured)';
      remoteSelect.appendChild(opt);
      remoteSelect.disabled = true;
      return;
    }

    remoteSelect.disabled = false;
    // Empty placeholder so no server is preselected by default; the real
    // SSH servers become visible only when the user opens the dropdown (down button).
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Select a server...';
    placeholder.disabled = true;
    remoteSelect.appendChild(placeholder);
    for (const server of servers) {
      const opt = document.createElement('option');
      opt.value = server.name;
      const detail = [server.skill, server.host].filter(Boolean).join(' \u00b7 ');
      opt.textContent = detail ? `${server.name} (${detail})` : server.name;
      remoteSelect.appendChild(opt);
    }
    // Enforce the empty default explicitly so nothing is preselected.
    remoteSelect.value = '';
  }

  // ---- Remote directory browsing (mirrors the local pane's loadDir) ----
  // Remote hosts are Linux-like, so '/' is always used as the separator.
  let remoteCurrentPath = '';

  function remoteJoinPath(dir: string, name: string): string {
    if (!dir) return '/' + name;
    return dir.endsWith('/') ? dir + name : dir + '/' + name;
  }

  function remoteParentPath(dir: string): string {
    if (!dir) return dir;
    const idx = dir.lastIndexOf('/');
    // Parent of a top-level directory (e.g. '/home') is the root '/'.
    // Without this the up button is a silent no-op at the parent of home.
    if (idx === 0) return '/';
    // No separator at all means there is no parent to go to.
    if (idx < 0) return dir;
    return dir.substring(0, idx);
  }

  // Browse a directory (relative to the login/home dir when `dir` is empty) on
  // the currently-selected remote server, exactly like loadDir does locally.
  async function loadRemoteDir(dir: string): Promise<void> {
    const server = remoteSelect.value;
    if (!server) return;
    remoteCurrentPath = dir;
    remoteList.innerHTML = '';

    const result = await window.axle.listRemoteDir(server, dir || undefined);

    if (result.error) {
      remotePathLabel.value = '';
      const errEl = document.createElement('div');
      errEl.className = 'dir-dialog-remote-error';
      errEl.textContent = result.error;
      remoteList.appendChild(errEl);
      return;
    }

    remoteCurrentPath = result.path || dir;
    remotePathLabel.value = remoteCurrentPath;

    // 'Up' navigation, mirroring the local pane.
    const up = document.createElement('button');
    up.textContent = '.. (up)';
    up.className = 'dir-up';
    up.addEventListener('click', () => {
      const p = remoteParentPath(remoteCurrentPath);
      if (p !== remoteCurrentPath) loadRemoteDir(p);
    });
    remoteList.appendChild(up);

    for (const d of result.dirs) {
      const item = document.createElement('button');
      item.textContent = d;
      item.className = 'dir-item';
      item.addEventListener('click', () => loadRemoteDir(remoteJoinPath(remoteCurrentPath, d)));
      remoteList.appendChild(item);
    }
  }

  // When a server is picked from the drop-down, start browsing at its home dir.
  remoteSelect.addEventListener('change', () => {
    const server = remoteSelect.value;
    if (!server) return;
    remoteCurrentPath = '';
    loadRemoteDir('');
  });

  localTab.addEventListener('click', () => showTab('local'));
  remoteTab.addEventListener('click', () => showTab('remote'));

  function joinPath(dir: string, name: string): string {
    // A bare drive root like 'C:' refers to the *current directory* on that
    // drive (not to its root), so normalize it to 'C:\' before joining:
    // joinPath('C:', 'Users') must yield 'C:\Users', not 'C:/Users'.
    if (/^[A-Za-z]:$/.test(dir)) return dir + '\\' + name;
    const sep = dir.includes('\\') ? '\\' : '/';
    return dir.endsWith(sep) ? dir + name : dir + sep + name;
  }

  function parentPath(dir: string): string {
    const sep = dir.includes('\\') ? '\\' : '/';
    const idx = dir.lastIndexOf(sep);
    // A Windows drive root must KEEP its trailing separator: the parent of
    // 'C:\Users' is 'C:\' (the real root), and 'C:\' itself has no parent.
    // The old code returned 'C:' (a drive-relative path, not the root), which
    // made listing directories at the root of a main drive like C:\ fail.
    if (idx === 2 && /^[A-Za-z]:$/.test(dir.substring(0, idx))) {
      return dir.substring(0, idx) + sep;
    }
    if (idx <= 0) return dir;
    return dir.substring(0, idx);
  }

  async function loadDir(dir: string): Promise<void> {
    currentPath = dir;
    pathLabel.value = dir;
    const dirs = await window.axle.listDir(dir);
    list.innerHTML = '';

    // 'Up' navigation
    const up = document.createElement('button');
    up.textContent = '.. (up)';
    up.className = 'dir-up';
    up.addEventListener('click', () => {
      const p = parentPath(currentPath);
      if (p !== currentPath) loadDir(p);
    });
    list.appendChild(up);

    for (const d of dirs) {
      const item = document.createElement('button');
      item.textContent = d;
      item.className = 'dir-item';
      item.addEventListener('click', () => loadDir(joinPath(currentPath, d)));
      list.appendChild(item);
    }
  }

  // Return a promise that resolves with the selected folder or null.
  return new Promise((resolve) => {
    // Tear down the modal: remove the overlay and detach the Escape listener.
    const cleanup = (): void => {
      document.removeEventListener('keydown', onKeydown);
      overlay.remove();
    };

    // Escape key closes the modal (treated as a cancel).
    const onKeydown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        cleanup();
        resolve(null);
      }
    };
    document.addEventListener('keydown', onKeydown);

    closeBtn.addEventListener('click', () => { cleanup(); resolve(null); });
    cancelBtn.addEventListener('click', () => { cleanup(); resolve(null); });
    selectBtn.addEventListener('click', () => {
      if (activeTab === 'remote') {
        let server = remoteSelect.value;
        if (!server) return;
        server = server.replace(/\/$/, '');
        // Signal a remote-server selection using a 'ssh://<name>' marker so
        // the caller can distinguish it from a local filesystem path.
        cleanup();
        resolve('ssh://' + server + '/' + remoteCurrentPath);
      } else {
        if (!currentPath) return;
        const chosen = currentPath;
        cleanup();
        resolve(chosen);
      }
    });

    // Clicking the backdrop (outside the dialog box) cancels the modal.
    overlay.addEventListener('click', (ev: MouseEvent) => {
      if (ev.target === overlay) {
        cleanup();
        resolve(null);
      }
    });

    // Initialise the dialog from the model's persisted working directory.
    //
    // 1) ALWAYS seed the LOCAL pane from the app's local working directory
    //    (process.cwd(), via getDefaultDir; fall back to a non-ssh
    //    getWorkingDir) so the Local tab stays usable even when the current
    //    working dir is remote.
    // 2) Ask the main process how to classify that dir (parsePath):
    //    remote  -> open the Remote tab and browse the ssh:// path;
    //    local   -> open the Local tab and browse that path.
    (async () => {
      // --- Seed the LOCAL pane (independent of the active working dir) ---
      let localSeed = '';
      try {
        localSeed = await window.axle.getDefaultDir();
      } catch {
        localSeed = '';
      }
      if (!localSeed) {
        try {
          const wd = await window.axle.getWorkingDir(modelName);
          // Only use it as a local seed when it is NOT an ssh:// path.
          if (wd && !/^ssh:\/\//i.test(wd)) localSeed = wd;
        } catch {
          localSeed = '';
        }
      }

      // --- Classify the persisted working dir (remote vs local) ---
      let info: WorkingDir | null = null;
      try {
        info = await window.axle.getWorkingDirInfo(modelName);
      } catch (e) {
        console.error('Failed to classify working dir:', e);
        info = null;
      }

      if (info && info.kind === 'remote') {
        const serverName = info.serverName;
        const remotePath = info.path;

        // Open the Remote tab and make sure the server list is populated.
        showTab('remote');
        await loadRemoteServers();

        // Ensure the server appears in the drop-down and is selected. If it is
        // not among the configured servers, inject it so the path is usable.
        if (serverName) {
          const hasOption = Array.from(remoteSelect.options).some((o) => o.value === serverName);
          if (!hasOption) {
            const opt = document.createElement('option');
            opt.value = serverName;
            opt.textContent = serverName;
            remoteSelect.appendChild(opt);
          }
          remoteSelect.disabled = false;
          remoteSelect.value = serverName;
        }

        // Seed the Local pane anyway so switching to Local works immediately.
        if (localSeed) loadDir(localSeed);

        // Browse the remote working dir (a '/' path browses from the root).
        if (remoteSelect.value) {
          await loadRemoteDir(remotePath || '');
        }
        return;
      }

      // Local (or unknown/unparseable) -> open the Local tab and browse.
      showTab('local');
      const seed = info && info.kind === 'local' && info.path ? info.path : localSeed;
      if (seed) loadDir(seed);
    })();
  });
}
