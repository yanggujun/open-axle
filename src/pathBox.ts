/**
 * pathBox.ts - the ONE searchable file-path box, shared by every surface that
 * shows which file is open.
 *
 * Three places in the application need to say "this is the file you are looking
 * at", and they are the SAME control:
 *
 *     view space header        src/viewSpace.ts   (the ACTIVE tab's file)
 *     code editor path line    src/fileEditor.ts  (floating and embedded)
 *     image path line          src/imageViewer.ts (floating and embedded)
 *
 * All three mount this module, so ONE style class family (.path-box*) draws
 * every instance and one piece of code owns the behaviour.
 *
 * The box is a READ-ONLY path line by default. The magnifier button sits INSIDE
 * the box, pinned to its RIGHT edge: pressing it turns the same box into an
 * editable search field (typing queries the file tree and the matches drop down
 * under the box) and pressing it again - or Escape, or a click outside - drops
 * the query and shows the plain, non-editable path again.
 *
 * NOTE: this is RENDERER code, so it must not import src/common/common.ts: that
 * module pulls in fs and ssh2. The bridge interface below declares only what
 * the box itself calls, exactly like FilesBridge in src/filesTab.ts.
 */

/** The subset of window.axle the path box needs. */
interface PathBoxBridge {
  /**
   * Search `basePath` for files whose NAME matches `query`. A bare word is a
   * substring match; a query containing regular-expression metacharacters is
   * used exactly as typed. Remote (ssh://) bases run the remote bash find.
   */
  findFiles(
    basePath: string,
    query: string,
    modelName?: string
  ): Promise<{
    ok: boolean;
    paths?: string[];
    error?: string;
    /**
     * True when the engine hit its own ceiling and stopped looking, so the
     * list is a prefix of the real matches rather than all of them. The box
     * SAYS so instead of quietly presenting a partial answer as complete.
     */
    truncated?: boolean;
  }>;
  /**
   * Working directory of the active model, used when the box has no file of
   * its own to search next to. A remote answer is an ssh:// path, which is
   * what main.ts needs to switch to the remote find.
   */
  getWorkingDirInfo?(modelName?: string): Promise<
    | { kind: 'local'; path: string }
    | { kind: 'remote'; serverName: string; path: string }
  >;
}

/** Read the bridge (it may be undefined during early startup). */
function getBridge(): Partial<PathBoxBridge> | undefined {
  return (window as unknown as { axle?: Partial<PathBoxBridge> }).axle;
}

/** What happens when a match is chosen and the host supplied no callback. */
type OpenHandler = (filePath: string) => void | Promise<void>;

let sharedOpenHandler: OpenHandler | null = null;

/**
 * Live name of the ACTIVE model, supplied by whichever host owns the tabs.
 *
 * resolveBaseDir asks the bridge for the working directory of THAT model on
 * every single search. Without this the bridge call carried no model name at
 * all, and the main process answers a nameless question with process.cwd()
 * (see axle:getWorkingDirInfo in src/main.ts) - so the box searched the
 * application's own start directory no matter which model the user was in and
 * no matter where that model's working directory had since moved.
 */
let sharedModelNameProvider: (() => string | null | undefined) | null = null;

/**
 * Install the provider above.
 *
 * src/viewSpace.ts registers one that reads its own `currentModelName`, so a
 * model switch is picked up by the very next keystroke instead of being frozen
 * at the moment the box was built.
 */
export function setPathBoxModelNameProvider(
  provider: (() => string | null | undefined) | null
): void {
  sharedModelNameProvider = provider;
}

/**
 * Every live path box, keyed by its root element.
 *
 * Lets a host reach the box WITHOUT threading a typed handle through every
 * surface: the Ctrl+P shortcut in src/viewSpace.ts only has the DOM, and this
 * registry turns 'the path box the user can see' back into its handle. A
 * WeakMap (not a Set) so a disposed box can never keep its element alive.
 */
const pathBoxHandles = new WeakMap<HTMLElement, PathBoxHandle>();

/**
 * Install the application-wide "open this file" action.
 *
 * src/viewSpace.ts calls this once, so a match picked in an editor's or a
 * preview's path line opens exactly the way the view space's own search does.
 * Injecting it keeps the module graph acyclic: viewSpace -> fileEditor ->
 * pathBox, and fileEditor never has to import viewSpace.
 */
export function setPathBoxOpenHandler(handler: OpenHandler | null): void {
  sharedOpenHandler = handler;
}

/** Options accepted by buildPathBox. */
export interface PathBoxOptions {
  /** Initial path shown in the read-only line. */
  path?: string;
  /** Text shown when no path is known (default 'No file open'). */
  emptyLabel?: string;
  /** Extra class on the root, for the host's own spacing/geometry. */
  className?: string;
  /**
   * Filter for matches. The view space passes its text/image classifier so the
   * dropdown never offers a file it cannot draw; hosts that can open anything
   * simply omit it.
   */
  accept?: (filePath: string) => boolean;
  /**
   * Directory the query runs against, asked per search so a host can answer
   * with the file it currently shows. Returning '' aborts the search.
   * Defaults to the parent directory of the current path, then to the active
   * model's working directory.
   */
  searchBaseDir?: () => string | Promise<string>;
  /** A match was chosen. Defaults to the app-wide handler. */
  onPick?: (filePath: string) => void | Promise<void>;
  /** Search mode was turned on (true) or off (false). */
  onSearchModeChange?: (searching: boolean) => void;
  /** Mount point; the root is appended here when given. */
  parent?: HTMLElement;
  /**
   * EDITABLE PATH variant (the Files tab): the box is an editable path field
   * from the start instead of a read-only line. The in-box magnifier still
   * turns the SAME field into a file SEARCH and back, so one control carries
   * both jobs exactly as it does in the view space and the editors.
   */
  editablePath?: boolean;
  /**
   * A typed path was confirmed (Enter, or leaving the field). Return false to
   * reject it: the box then restores the path it was showing and flashes red.
   */
  onPathCommit?: (typed: string) => boolean | Promise<boolean>;
}

/** Live handle returned by buildPathBox. */
export interface PathBoxHandle {
  /** The root element, already carrying the .path-box markup. */
  el: HTMLElement;
  /** Show a new path; leaves search mode when the path actually changes. */
  setPath(path: string): void;
  /** Drop the query and go back to the plain path line. */
  exitSearch(): void;
  /**
   * Open search mode programmatically (the Ctrl+P shortcut in the view
   * space): the box becomes an editable field, ready to type, exactly as if
   * the magnifier button had been pressed.
   */
  enterSearch(): void;
  /** True while the box is an editable search field. */
  isSearching(): boolean;
  /** Remove listeners and timers (idempotent). */
  dispose(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Typing must pause this long before a query runs (it coalesces a burst). */
const SEARCH_DEBOUNCE_MS = 200;

/**
 * Matches actually rendered in the dropdown (a query may return more).
 *
 * This is a RENDERING ceiling, not a search limit: the engine returns up to
 * FIND_MAX_RESULTS hits and the host's accept classifier may discard some, so
 * a small number here silently hid real matches. When the cap IS reached the
 * dropdown now says so instead of presenting the list as complete.
 */
const MAX_VISIBLE_MATCHES = 300;

/** Toggle glyph: a magnifier drawn with the viewers' own stroke style. */
const ICON_SEARCH = [
  'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9z',
  'M10.6 10.6 14 14'
];

const TOGGLE_LABEL = 'Search for a file';
const TOGGLE_LABEL_ACTIVE = 'Show the file path';
const SEARCH_PLACEHOLDER = 'Search files by name or regular expression';
/** Placeholder of the EDITABLE PATH variant (the Files tab) while it is not searching. */
const PATH_PLACEHOLDER = 'Type a directory path and press Enter';
const DEFAULT_EMPTY_LABEL = 'No file open';

/** Directory part of a path; both separators are understood. */
function parentDirOf(filePath: string): string {
  const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return cut > 0 ? filePath.slice(0, cut) : filePath;
}

/** Last path segment, used as the display name of a match. */
function baseNameOf(filePath: string): string {
  const cut = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return cut >= 0 ? filePath.slice(cut + 1) : filePath;
}

/** Build a small stroke icon from path data, matching the viewer headers. */
const buildIcon = (paths: string[]): SVGSVGElement => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const pathEl = document.createElementNS(SVG_NS, 'path');
    pathEl.setAttribute('d', d);
    pathEl.setAttribute('fill', 'none');
    pathEl.setAttribute('stroke', 'currentColor');
    pathEl.setAttribute('stroke-width', '1.5');
    pathEl.setAttribute('stroke-linecap', 'round');
    pathEl.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(pathEl);
  }
  return svg;
};

/**
 * Build the shared path box and return a handle to it.
 *
 * The root is NOT attached to the document here (unless `parent` is given), so
 * the caller can put it exactly where its own layout wants it and measure it
 * afterwards, which is what src/imageViewer.ts does with its chrome maths.
 */
export function buildPathBox(options: PathBoxOptions = {}): PathBoxHandle {
  const emptyLabel = options.emptyLabel ?? DEFAULT_EMPTY_LABEL;

  // ---- DOM ----
  const rootEl = document.createElement('div');
  rootEl.className = options.className ? 'path-box ' + options.className : 'path-box';

  const textEl = document.createElement('span');
  textEl.className = 'path-box-text';

  const inputEl = document.createElement('input');
  inputEl.className = 'path-box-input hidden';
  inputEl.type = 'text';
  inputEl.spellcheck = false;
  inputEl.autocomplete = 'off';
  inputEl.placeholder = SEARCH_PLACEHOLDER;
  inputEl.setAttribute('aria-label', SEARCH_PLACEHOLDER);

  const toggleEl = document.createElement('button');
  toggleEl.className = 'path-box-toggle';
  toggleEl.type = 'button';
  toggleEl.appendChild(buildIcon(ICON_SEARCH));
  toggleEl.title = TOGGLE_LABEL;
  toggleEl.setAttribute('aria-label', TOGGLE_LABEL);
  toggleEl.setAttribute('aria-pressed', 'false');

  const resultsEl = document.createElement('div');
  resultsEl.className = 'path-box-results hidden';
  resultsEl.setAttribute('role', 'listbox');
  resultsEl.setAttribute('aria-label', 'Matching files');

  rootEl.appendChild(textEl);
  rootEl.appendChild(inputEl);
  rootEl.appendChild(toggleEl);
  rootEl.appendChild(resultsEl);

  // ---- State ----
  let currentPath = options.path ?? '';
  let searchMode = false;
  let disposed = false;
  let timer: number | null = null;
  /** Bumped per search so a slow answer cannot overwrite a newer one. */
  let token = 0;
  /** Paths of the current match list, in display order. */
  let matches: string[] = [];
  /** Keyboard-selected row, -1 when nothing is selectable. */
  let selected = -1;

  /**
   * EDITABLE PATH variant (the Files tab): the box is an editable path field
   * instead of a read-only line, so the SAME control is the directory box and,
   * once the magnifier is pressed, the file search. One control, two jobs - the
   * Files tab no longer needs its own markup beside the shared box.
   */
  const editablePath = options.editablePath === true;

  /** Paint the read-only line (and its tooltip). */
  const renderPath = (): void => {
    textEl.textContent = currentPath || emptyLabel;
    textEl.title = currentPath;
    // The editable variant keeps its text in the INPUT, so the value follows the
    // path whenever the box is not in search mode (in search mode the field
    // holds the query and must not be overwritten).
    if (editablePath && !searchMode) {
      inputEl.value = currentPath;
      inputEl.title = currentPath;
    }
  };
  renderPath();

  // The editable variant starts as a FIELD: the read-only line is hidden and the
  // box carries the directory placeholder instead of the search one.
  if (editablePath) {
    textEl.classList.add('hidden');
    inputEl.classList.remove('hidden');
    inputEl.placeholder = PATH_PLACEHOLDER;
    inputEl.setAttribute('aria-label', PATH_PLACEHOLDER);
  }

  // ---- Dropdown ----
  const showResults = (): void => {
    resultsEl.classList.remove('hidden');
  };

  const hideResults = (): void => {
    resultsEl.classList.add('hidden');
    resultsEl.textContent = '';
    matches = [];
    selected = -1;
  };

  /** Draw one non-selectable line in the dropdown. */
  const renderHint = (text: string): void => {
    resultsEl.textContent = '';
    const hint = document.createElement('span');
    hint.className = 'path-box-hint';
    hint.textContent = text;
    resultsEl.appendChild(hint);
    matches = [];
    selected = -1;
    showResults();
  };

  /** Paint the keyboard selection on the rendered rows. */
  const updateSelection = (): void => {
    const rows = resultsEl.querySelectorAll('.path-box-result');
    for (let i = 0; i < rows.length; i++) {
      rows[i].classList.toggle('selected', i === selected);
    }
    const chosen = resultsEl.querySelector('.path-box-result.selected');
    if (chosen && typeof (chosen as HTMLElement).scrollIntoView === 'function') {
      (chosen as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
  };

  /**
 * Render the match list: ONE line per file - the name first, then its dimmed
 * directory. The single-line layout is set by the .path-box-result flex row in
 * src/workingDir.css; this function only builds the two spans, in that order.
 */
  const renderMatches = (paths: string[], truncated = false): void => {
    resultsEl.textContent = '';
    // Only the REAL matches go into `matches`: the truncation hint below is a
    // non-selectable .path-box-hint, so keyboard navigation and Enter can never
    // land on it.
    matches = paths.slice();
    selected = paths.length > 0 ? 0 : -1;

    for (let i = 0; i < paths.length; i++) {
      const filePath = paths[i];
      const row = document.createElement('div');
      row.className = 'path-box-result';
      row.setAttribute('role', 'option');
      row.title = filePath;

      const nameEl = document.createElement('span');
      nameEl.className = 'path-box-result-name';
      nameEl.textContent = baseNameOf(filePath);

      const dirEl = document.createElement('span');
      dirEl.className = 'path-box-result-dir';
      dirEl.textContent = parentDirOf(filePath);

      row.appendChild(nameEl);
      row.appendChild(dirEl);
      // mousedown (not click) so the row opens before the capture-phase outside
      // handler can leave search mode and tear the dropdown down.
      row.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openMatch(filePath);
      });
      row.addEventListener('mouseenter', () => {
        selected = i;
        updateSelection();
      });
      resultsEl.appendChild(row);
    }

    // SAY when the list is a prefix. A cut list used to look exactly like a
    // complete one, which is why "it cannot find all hits" was so hard to see:
    // the misses looked like non-existence. The hint is a plain span, so it is
    // never a keyboard target.
    if (truncated) {
      const more = document.createElement('span');
      more.className = 'path-box-hint';
      more.textContent = 'Showing the first ' + String(paths.length) +
        ' matches - refine the query to see more.';
      resultsEl.appendChild(more);
    }

    updateSelection();
    showResults();
  };

  // ---- Search ----
  /**
   * Directory the query runs against.
   *
   * The host's searchBaseDir answer still wins when a host supplied one.
   * Otherwise the query ALWAYS runs against the active model's WORKING
   * DIRECTORY - local or remote - regardless of where the open file lives, so
   * files in a PARENT or SIBLING directory of the open file are found too.
   *
   * The open file's own folder is only a last-resort fallback, used when no
   * working directory can be resolved at all (bridge not ready, or no model).
   * A remote working directory arrives as an ssh:// path, which is exactly
   * what the main process needs to pick its remote find.
   */
  const resolveBaseDir = async (): Promise<string> => {
    if (options.searchBaseDir) {
      try {
        return await options.searchBaseDir();
      } catch (err) {
        console.error('[pathBox] searchBaseDir handler failed', err);
        return '';
      }
    }

    const bridge = getBridge();
    let workspaceDir = '';
    if (bridge && typeof bridge.getWorkingDirInfo === 'function') {
      // Ask for the ACTIVE MODEL's working directory, on EVERY search. The name
      // is read here rather than captured when the box was built, so a model
      // switch - or a cd inside the current model - is picked up by the next
      // keystroke. This call used to pass NO name at all, and the main process
      // answers a nameless question with process.cwd() (axle:getWorkingDirInfo
      // in src/main.ts), which is exactly why the search kept walking the
      // application's own start directory instead of the active model's tree.
      let activeModel: string | undefined;
      if (sharedModelNameProvider) {
        try {
          activeModel = sharedModelNameProvider() ?? undefined;
        } catch (err) {
          console.error('[pathBox] model-name provider failed', err);
        }
      }
      try {
        const info = await bridge.getWorkingDirInfo(activeModel);
        if (info) {
          workspaceDir = info.kind === 'remote'
            ? 'ssh://' + info.serverName + info.path
            : info.path;
        }
      } catch (err) {
        workspaceDir = '';
      }
    }

    // Search the active model's WORKING DIRECTORY, always - local or remote -
    // regardless of where the currently open file lives. The working dir IS the
    // project the user is working in, so a query must reach EVERY file inside
    // it, including ones in a parent or sibling directory of the open file.
    // Scoping the walk to the open file's own folder hid exactly those matches.
    if (workspaceDir) {
      return workspaceDir;
    }
    // No working directory could be resolved (bridge not ready / no model):
    // fall back to the open file's own folder, then to nothing.
    if (currentPath) return parentDirOf(currentPath);
    return '';
  };

  /** Run the query currently in the field and paint the matches. */
  const runSearch = async (): Promise<void> => {
    if (disposed) return;
    const query = inputEl.value.trim();
    const mine = ++token;

    // An emptied box is not a search: drop the list instead of walking the tree.
    if (!query) {
      hideResults();
      return;
    }

    const bridge = getBridge();
    if (!bridge || typeof bridge.findFiles !== 'function') {
      renderHint('File search is unavailable: the application bridge is not ready.');
      return;
    }

    const baseDir = await resolveBaseDir();
    if (disposed || mine !== token) return;
    if (!baseDir) {
      renderHint('Open a file first to search next to it.');
      return;
    }

    const result = await bridge.findFiles(baseDir, query);
    // A newer keystroke already started another search: this answer is stale.
    if (disposed || mine !== token) return;

    if (!result || !result.ok) {
      renderHint((result && result.error) || 'Search failed.');
      return;
    }

    const found: string[] = [];
    const listed = result.paths || [];
    // The cap is checked BEFORE a candidate is consumed, so `capped` means
    // 'candidates were left over' - a length comparison afterwards could not
    // tell 300-of-300 from 300-of-3000, and the accept filter below makes the
    // list length even less informative.
    let capped = false;
    for (let i = 0; i < listed.length; i++) {
      if (found.length >= MAX_VISIBLE_MATCHES) {
        capped = true;
        break;
      }
      const candidate = listed[i];
      if (options.accept && !options.accept(candidate)) continue;
      found.push(candidate);
    }

    // Either of the two ceilings may have cut the list: this one, or the
    // engine's own (reported by the main process).
    const truncated = capped || result.truncated === true;

    if (found.length === 0) {
      // With the accept filter in play, an empty list after a truncated search
      // is not proof of absence - say which situation it is.
      renderHint(
        truncated
          ? 'No matching file here - the search was cut short. Refine the query.'
          : 'No matching file.'
      );
      return;
    }
    renderMatches(found, truncated);
  };

  /**
   * Queue a search 200ms after the last keystroke.
   *
   * 'input' fires for every character TYPED or REMOVED (and for pastes and
   * cuts), so an edit never goes unnoticed; the delay only coalesces a burst
   * of keystrokes into one directory walk.
   */
  const scheduleSearch = (): void => {
    if (timer !== null) window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      timer = null;
      void runSearch();
    }, SEARCH_DEBOUNCE_MS);
  };

  /** Choose a match: leave search mode, then hand the path to the host. */
  const openMatch = (filePath: string): void => {
    setSearchMode(false);
    const handler = options.onPick ?? sharedOpenHandler;
    if (!handler) return;
    try {
      void handler(filePath);
    } catch (err) {
      console.error('[pathBox] onPick handler failed', err);
    }
  };

  // ---- Search mode ----
  /**
   * Turn the box into a search field (`on`) or back into plain path text.
   *
   * LEAVING search mode always clears the field and the dropdown, so the plain
   * path is what the user sees again and a half-typed query can never leak into
   * the next time the box is opened.
   */
  function setSearchMode(on: boolean): void {
    if (disposed || searchMode === on) return;
    searchMode = on;

    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
    token++;

    toggleEl.classList.toggle('active', on);
    toggleEl.setAttribute('aria-pressed', on ? 'true' : 'false');
    toggleEl.title = on ? TOGGLE_LABEL_ACTIVE : TOGGLE_LABEL;
    toggleEl.setAttribute('aria-label', toggleEl.title);

    // The editable variant is a FIELD in both modes: only the placeholder and
    // the value change, so toggling never swaps the element the user is typing
    // into (which would drop focus mid-gesture).
    if (editablePath) {
      textEl.classList.add('hidden');
      inputEl.classList.remove('hidden');
      inputEl.placeholder = on ? SEARCH_PLACEHOLDER : PATH_PLACEHOLDER;
      inputEl.setAttribute('aria-label', inputEl.placeholder);
    } else {
      textEl.classList.toggle('hidden', on);
      inputEl.classList.toggle('hidden', !on);
    }

    if (on) {
      inputEl.value = '';
      inputEl.focus();
      inputEl.select();
    } else {
      inputEl.value = '';
      inputEl.blur();
    }

    hideResults();
    renderPath();

    if (options.onSearchModeChange) {
      try {
        options.onSearchModeChange(on);
      } catch (err) {
        console.error('[pathBox] onSearchModeChange handler failed', err);
      }
    }
  }

  // ---- Events ----
  const onToggleClick = (): void => setSearchMode(!searchMode);

  const onInput = (): void => {
    // While the box is a PLAIN PATH field (the editable variant, magnifier off)
    // typing is editing a directory, not a query: no search is started.
    if (!searchMode) return;
    scheduleSearch();
  };

  /** True while a typed path is being verified, so blur after Enter cannot re-commit. */
  let committing = false;

  /** Commit the typed directory (editable variant only). */
  const commitTypedPath = (): void => {
    if (!editablePath || searchMode || disposed || committing) return;
    const typed = inputEl.value.trim();
    if (!typed || typed === currentPath) {
      inputEl.value = currentPath;
      return;
    }
    const commit = options.onPathCommit;
    if (!commit) return;

    committing = true;
    const finish = (ok: boolean): void => {
      committing = false;
      if (disposed) return;
      if (ok) {
        // The host has already reported the applied path through setPath(), so
        // the field shows the directory it now stands for.
        inputEl.value = currentPath;
      } else {
        rejected();
      }
    };

    try {
      const pending = commit(typed);
      if (typeof pending === 'boolean') {
        finish(pending);
      } else {
        void Promise.resolve(pending).then(finish, (err) => {
          console.error('[pathBox] onPathCommit handler failed', err);
          finish(false);
        });
      }
    } catch (err) {
      console.error('[pathBox] onPathCommit handler failed', err);
      finish(false);
    }
  };

  /** Reject a typed path: restore the shown one and flash the box red. */
  const rejected = (): void => {
    inputEl.value = currentPath;
    rootEl.classList.add('invalid');
    window.setTimeout(() => {
      if (!disposed) rootEl.classList.remove('invalid');
    }, 1200);
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      // In PATH mode the field cannot be left by Escape: the value is restored
      // and the box keeps showing the directory it already stands for.
      if (!searchMode) {
        inputEl.value = currentPath;
        inputEl.blur();
        return;
      }
      setSearchMode(false);
      return;
    }
    if (ev.key === 'Enter') {
      if (!searchMode) {
        if (!editablePath) return;
        ev.preventDefault();
        commitTypedPath();
        return;
      }
      if (matches.length === 0) return;
      ev.preventDefault();
      const index = selected >= 0 ? selected : 0;
      const chosen = matches[index];
      if (chosen) openMatch(chosen);
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (matches.length === 0) return;
      ev.preventDefault();
      const step = ev.key === 'ArrowDown' ? 1 : -1;
      const next = selected + step;
      if (next < 0) selected = matches.length - 1;
      else if (next >= matches.length) selected = 0;
      else selected = next;
      updateSelection();
    }
  };

  /** Leave search mode when the pointer goes down anywhere outside the box. */
  const onDocumentMouseDown = (ev: MouseEvent): void => {
    if (!searchMode) return;
    const target = ev.target as Node | null;
    if (!target) return;
    if (rootEl.contains(target)) return;
    setSearchMode(false);
  };

  /**
   * Leaving the field confirms the typed directory (editable variant only), so
   * clicking away behaves like Enter instead of silently discarding the edit.
   * The magnifier is excluded: pressing it moves focus out of the field and
   * that gesture MEANS 'search', not 'change directory'.
   */
  const onInputBlur = (ev: FocusEvent): void => {
    if (!editablePath || searchMode) return;
    const related = ev.relatedTarget as Node | null;
    if (related && rootEl.contains(related)) return;
    commitTypedPath();
  };

  toggleEl.addEventListener('click', onToggleClick);
  inputEl.addEventListener('input', onInput);
  inputEl.addEventListener('keydown', onKeyDown);
  inputEl.addEventListener('blur', onInputBlur);
  // Capture phase, so a click on a match row still reaches the row first.
  document.addEventListener('mousedown', onDocumentMouseDown, true);

  if (options.parent) options.parent.appendChild(rootEl);

  // ---- Handle ----
  const handle: PathBoxHandle = {
    el: rootEl,
    setPath(path: string): void {
      if (disposed || path === currentPath) return;
      currentPath = path;
      // A directory change reported WHILE the user is typing in the editable
      // field must not rewrite what they are typing; the value is painted on
      // the next renderPath (blur / leave) instead.
      if (!editablePath || document.activeElement !== inputEl) {
        renderPath();
      }
      // A different file means a different neighbourhood: drop the query.
      if (searchMode) setSearchMode(false);
    },
    exitSearch(): void {
      setSearchMode(false);
    },
    enterSearch(): void {
      // setSearchMode(true) clears the field, focuses and selects it, and
      // hides any stale dropdown, so the user can start typing at once.
      setSearchMode(true);
    },
    isSearching(): boolean {
      return searchMode;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      token++;
      toggleEl.removeEventListener('click', onToggleClick);
      inputEl.removeEventListener('input', onInput);
      inputEl.removeEventListener('keydown', onKeyDown);
      inputEl.removeEventListener('blur', onInputBlur);
      document.removeEventListener('mousedown', onDocumentMouseDown, true);
      rootEl.remove();
      pathBoxHandles.delete(rootEl);
    }
  };

  // Make the box reachable from the DOM alone (see enterSearchInVisiblePathBox).
  pathBoxHandles.set(rootEl, handle);

  return handle;
}

/**
 * Open search mode on the VISIBLE path box inside `scope`.
 *
 * Used by the Ctrl+P shortcut of src/viewSpace.ts, which owns the area's DOM
 * but not the surfaces mounted in it: rather than threading a typed handle
 * through every viewer, the box is found the way a user finds it - by looking.
 * Only a box that is really PAINTED qualifies (it must have client rects), so
 * the box of an inactive tab - hidden with an inline `display: none` - is
 * skipped and the shortcut lands on whichever tab the user is actually on.
 *
 * Returns true when a box was put into search mode (the caller then swallows
 * the shortcut), false when this area shows nothing searchable.
 */
export function enterSearchInVisiblePathBox(scope: ParentNode | null): boolean {
  if (!scope) return false;
  const boxes = Array.from(scope.querySelectorAll('.path-box')) as HTMLElement[];
  for (const el of boxes) {
    const handle = pathBoxHandles.get(el);
    if (!handle) continue; // not one of ours (a static copy in some markup)

    // Visibility is decided by LAYOUT, not by a class name: the view space
    // hides inactive tabs with an inline `display: none` (no .hidden class),
    // and a box that cannot take focus must not swallow the shortcut. An
    // element with no client rects is either detached or inside a hidden
    // ancestor, which covers both cases with one test.
    if (!el.isConnected) continue;
    if (el.getClientRects().length === 0) continue;

    handle.enterSearch();
    return true;
  }
  return false;
}
