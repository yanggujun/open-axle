/**
 * htmlPreview.ts - a MODAL dialog that renders an HTML file in an embedded
 * Chromium view (Electron's <webview>), so a page is shown the way a browser
 * draws it instead of as its source text in a view-space tab.
 *
 * Opened by the Files tab's row 'View' action for .html / .htm files (see
 * startViewFile in src/filesTab.ts). The 'Edit' action is deliberately NOT
 * changed: it still opens the file's SOURCE in the Monaco editor.
 *
 * A LOCAL file is loaded through a file:// URL, so relative scripts, styles and
 * images next to the document resolve exactly as they would in a browser. A
 * REMOTE (ssh://) file has no such URL a webview could reach, so its already-
 * read source is wrapped in a blob: URL instead - the page still renders, only
 * sibling assets cannot be loaded.
 *
 * Requires `webviewTag: true` in the BrowserWindow webPreferences (see
 * src/main.ts); without it <webview> is inert.
 *
 * DELIBERATELY EXCLUDED FROM THE 500 ms REFRESH THREAD.
 *
 * src/fileRefresh.ts keeps every open file in step with what is on disk, and it
 * covers the view-space tabs and the code editor dialogs - but NOT this one,
 * for three reasons:
 *
 *   1. it is not a view-space tab. It is a modal <webview> opened by the Files
 *      tab, so nothing in src/viewSpace.ts builds it or could register it;
 *   2. refreshing it would mean RELOADING A DOCUMENT - `view.reload()`, or
 *      rebuilding the blob: URL a remote preview depends on - which paints a
 *      visible flash and loses the page's own scroll position and state;
 *   3. RefreshKind in src/fileRefresh.ts has no 'html' member at all, so the
 *      ticker cannot reach this dialog even by mistake.
 *
 * A page that changed on disk therefore shows its new content the next time it
 * is opened, which is exactly how a browser behaves with a reopened tab.
 */
import './htmlPreview.css';
import { MAXIMIZE_PATHS, RESTORE_PATHS } from './icons';

/** Arguments accepted by openHtmlPreview. */
export interface HtmlPreviewOptions {
  /** Display name shown in the dialog header. */
  fileName: string;
  /** Full bridge path: an absolute local path or an 'ssh://<server>/...' URL. */
  filePath: string;
  /**
   * Raw HTML source. Used to render a REMOTE (ssh://) file, which has no
   * file:// URL a webview can load; ignored for local files, which load from
   * disk directly so their sibling assets resolve.
   */
  content?: string;
}

/** Class on the full-screen backdrop that hosts the dialog. */
const OVERLAY_CLASS = 'html-preview-overlay';

/** The single open overlay, if any (only one preview exists at a time). */
let currentOverlay: HTMLDivElement | null = null;

/** Per-overlay teardown (revokes the blob URL, detaches the key listener). */
const overlayDisposers = new WeakMap<HTMLDivElement, () => void>();

/**
 * Open the HTML preview for `opts` in a modal dialog. Any previously open
 * preview is closed first, so exactly one dialog is ever on screen.
 */
export function openHtmlPreview(opts: HtmlPreviewOptions): void {
  // One dialog at a time.
  closeHtmlPreview();

  const overlay = document.createElement('div');
  overlay.className = OVERLAY_CLASS;

  const dialog = document.createElement('div');
  dialog.className = 'html-preview';

  // ---- Header: title + close ----
  const header = document.createElement('div');
  header.className = 'html-preview-header';

  const title = document.createElement('div');
  title.className = 'html-preview-title';
  title.textContent = opts.fileName;
  title.title = opts.filePath;

  // Maximize / restore toggle, placed left of the close button, matching the
  // file editor and image viewer dialogs. The glyph swaps between the two
  // inline SVGs from src/icons.ts and currentColor keeps it in step with the
  // hover colour set in htmlPreview.css.
  const maxBtn = document.createElement('button');
  maxBtn.type = 'button';
  maxBtn.className = 'html-preview-max';
  let maximized = false;

  // ---- Drag-to-move state (see onHeaderMouseDown / onMoveMove) ----
  // Last top-left and size the user dragged the dialog to, in VIEWPORT px, plus
  // a "has a position" flag so an untouched dialog keeps its flex-CENTRED
  // default instead of snapping to 0/0. moveOffset is the pointer's offset
  // inside the bar; headerDragMoved marks a drag that actually displaced the
  // dialog so its trailing double-click does not also toggle maximize.
  let userLeft = 0;
  let userTop = 0;
  let userWidth = 0;
  let userHeight = 0;
  let hasUserPos = false;
  let moveOffsetX = 0;
  let moveOffsetY = 0;
  let headerDragMoved = false;
  // The dialog's size, measured ONCE when the gesture starts and reused for
  // its whole duration.
  //
  // It must NOT be re-read from dialog.offsetWidth/offsetHeight on every
  // mousemove: offsetWidth is an OUTER size (content + padding + border),
  // while an inline width/height sets the CONTENT box, so every
  // read-then-write cycle adds the frame again and the dialog visibly GROWS
  // while it is being dragged. A measurement taken before any inline size is
  // applied keeps a move a pure translation.
  let moveWidth = 0;
  let moveHeight = 0;
  // Set once the current gesture has pinned the box to an explicit fixed
  // position and size, so those inline styles are written exactly one time
  // instead of on every frame.
  let movePinned = false;

  const onToggleMaximize = (): void => {
    maximized = !maximized;
    dialog.classList.toggle('maximized', maximized);

    // A dragged inline position/size would beat the stylesheet's .maximized
    // geometry, so both are dropped while pinned and re-applied on restore,
    // putting the dialog back exactly where the user moved/resized it.
    if (maximized) {
      dialog.style.position = '';
      dialog.style.margin = '';
      dialog.style.left = '';
      dialog.style.top = '';
      dialog.style.width = '';
      dialog.style.height = '';
    } else if (hasUserPos) {
      dialog.style.position = 'fixed';
      dialog.style.margin = '0';
      dialog.style.left = userLeft + 'px';
      dialog.style.top = userTop + 'px';
      if (userWidth > 0 && userHeight > 0) {
        dialog.style.width = userWidth + 'px';
        dialog.style.height = userHeight + 'px';
      }
    }

    maxBtn.replaceChildren(buildIcon(maximized ? RESTORE_PATHS : MAXIMIZE_PATHS));
    const label = maximized ? 'Restore size' : 'Maximize to screen';
    maxBtn.title = label;
    maxBtn.setAttribute('aria-label', label);
    maxBtn.setAttribute('aria-pressed', maximized ? 'true' : 'false');
  };

  maxBtn.appendChild(buildIcon(MAXIMIZE_PATHS));
  maxBtn.title = 'Maximize to screen';
  maxBtn.setAttribute('aria-label', 'Maximize to screen');
  maxBtn.setAttribute('aria-pressed', 'false');
  maxBtn.addEventListener('click', onToggleMaximize);

  // Double-click anywhere on the title bar toggles maximize / restore, the way
  // a native window title bar behaves - matching the code editor dialog. A
  // double-click that lands on one of the header's buttons (maximize, close)
  // is IGNORED so those buttons keep their own click semantics.
  const onHeaderDoubleClick = (e: MouseEvent): void => {
    if (e.target instanceof Element && e.target.closest('button')) return;
    // A double-click that followed an actual drag must not also toggle; reset
    // the flag so the NEXT clean double-click toggles normally.
    if (headerDragMoved) {
      headerDragMoved = false;
      return;
    }
    onToggleMaximize();
  };
  header.addEventListener('dblclick', onHeaderDoubleClick);

  // ---- Drag to move ----
  // Pressing the title bar and dragging MOVES the dialog inside the app's main
  // work area, like a native window title bar. Only the non-maximized dialog
  // moves; a maximized box is pinned by the stylesheet.
  const headerBandTop = (): number => {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--app-header-height');
    const px = parseFloat(raw);
    return Number.isFinite(px) ? px : 0;
  };

  const onHeaderMouseDown = (e: MouseEvent): void => {
    if (maximized || e.button !== 0) return;
    // Let the header's own controls (maximize, close) keep their click/drag
    // behaviour instead of starting a window move.
    if (e.target instanceof Element && e.target.closest('button, input, a')) return;

    const rect = dialog.getBoundingClientRect();
    moveOffsetX = e.clientX - rect.left;
    moveOffsetY = e.clientY - rect.top;
    userLeft = rect.left;
    userTop = rect.top;
    // Remember the size HERE, before any inline style is written, and use
    // this same pair for the whole gesture. The box is not border-box, so
    // feeding a re-measured offsetWidth back into style.width on every
    // mousemove adds the padding and the border again and the dialog grows
    // while it is dragged; a size captured once cannot ratchet.
    //
    // rect gives the exact fractional box, which keeps the pinning step from
    // rounding a hairline off the width.
    moveWidth = rect.width;
    moveHeight = rect.height;
    movePinned = false;
    headerDragMoved = false;

    dialog.classList.add('moving');
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMoveMove);
    window.addEventListener('mouseup', onMoveEnd);
    e.preventDefault();
  };

  const onMoveMove = (e: MouseEvent): void => {
    // The size measured at mousedown, NOT dialog.offsetWidth/offsetHeight:
    // those describe the OUTER box (content + padding + border) and writing
    // them back into style.width on every frame would add the frame again, so
    // the dialog grew a pixel or two per mousemove while it was dragged.
    const w = moveWidth;
    const h = moveHeight;
    const bandTop = headerBandTop();

    const maxLeft = Math.max(0, window.innerWidth - w);
    const maxTop = Math.max(bandTop, window.innerHeight - h);
    let left = e.clientX - moveOffsetX;
    let top = e.clientY - moveOffsetY;
    left = Math.min(Math.max(left, 0), maxLeft);
    top = Math.min(Math.max(top, bandTop), maxTop);

    userLeft = Math.round(left);
    userTop = Math.round(top);
    hasUserPos = true;
    headerDragMoved = true;

    // Switch from the flex-CENTRED default to an explicit fixed position,
    // pinning the captured size so converting to fixed positioning does not
    // resize it.
    //
    // The size is written ONCE per gesture (movePinned) rather than on every
    // frame: re-applying an unchanged width/height is pointless work and, more
    // importantly, it is what used to let a rounded measurement creep into the
    // box and inflate it. Only the position keeps changing from here on.
    if (!movePinned) {
      dialog.style.position = 'fixed';
      dialog.style.margin = '0';
      dialog.style.width = w + 'px';
      dialog.style.height = h + 'px';
      userWidth = w;
      userHeight = h;
      movePinned = true;
    }
    dialog.style.left = userLeft + 'px';
    dialog.style.top = userTop + 'px';
  };

  const onMoveEnd = (): void => {
    dialog.classList.remove('moving');
    document.body.style.userSelect = '';
    window.removeEventListener('mousemove', onMoveMove);
    window.removeEventListener('mouseup', onMoveEnd);
  };

  header.addEventListener('mousedown', onHeaderMouseDown);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'html-preview-close';
  closeBtn.textContent = '\u2715';
  closeBtn.title = 'Close (Escape)';

  header.appendChild(title);
  header.appendChild(maxBtn);
  header.appendChild(closeBtn);

  // ---- Path line ----
  const pathLine = document.createElement('div');
  pathLine.className = 'html-preview-path';
  pathLine.textContent = opts.filePath;
  pathLine.title = opts.filePath;

  // ---- Body: the embedded Chromium view ----
  const body = document.createElement('div');
  body.className = 'html-preview-body';

  // <webview> is not in TypeScript's HTMLElementTagNameMap, so createElement
  // yields a plain HTMLElement; the attributes below are what Electron reads.
  const view = document.createElement('webview');
  view.className = 'html-preview-view';
  view.setAttribute('nodeintegration', 'false');
  view.setAttribute('allowpopups', 'false');
  // Keep the previewed page isolated from the editor UI.
  view.setAttribute('webpreferences', 'contextIsolation=yes');

  let objectUrl: string | null = null;
  const isRemote = opts.filePath.startsWith('ssh://');
  if (isRemote) {
    // A remote file cannot be reached over file://; render its source via a
    // blob: URL when the source was supplied. If it was not, the body stays
    // blank rather than failing to load a bogus file:// path.
    if (opts.content) {
      objectUrl = URL.createObjectURL(new Blob([opts.content], { type: 'text/html' }));
      view.setAttribute('src', objectUrl);
    }
  } else {
    view.setAttribute('src', fileUrl(opts.filePath));
  }

  body.appendChild(view);

  dialog.appendChild(header);
  dialog.appendChild(pathLine);
  dialog.appendChild(body);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  currentOverlay = overlay;

  // ---- Dismiss handling ----
  // Escape closes, exactly like the other modal dialogs in the app.
  const onKey = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeHtmlPreview();
    }
  };
  window.addEventListener('keydown', onKey, true);

  const dispose = (): void => {
    window.removeEventListener('keydown', onKey, true);
    header.removeEventListener('dblclick', onHeaderDoubleClick);
    header.removeEventListener('mousedown', onHeaderMouseDown);
    window.removeEventListener('mousemove', onMoveMove);
    window.removeEventListener('mouseup', onMoveEnd);
    document.body.style.userSelect = '';
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };
  overlayDisposers.set(overlay, dispose);

  closeBtn.addEventListener('click', () => closeHtmlPreview());
  // A click on the dimmed backdrop (not the dialog itself) also closes.
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) {
      closeHtmlPreview();
    }
  });

  closeBtn.focus();
}

/**
 * Close the open HTML preview (if any) and run its teardown. Idempotent, so it
 * is safe to call when nothing is open.
 */
export function closeHtmlPreview(): void {
  if (!currentOverlay) return;
  const overlay = currentOverlay;
  currentOverlay = null;

  const dispose = overlayDisposers.get(overlay);
  if (dispose) {
    try {
      dispose();
    } catch {
      // Teardown is best-effort; the overlay is removed regardless.
    }
    overlayDisposers.delete(overlay);
  }

  overlay.remove();
}

/**
 * Build a small stroke icon from path data, matching the other dialogs.
 *
 * Same convention the file editor, the image viewer and the view space use:
 * a 16x16 viewBox drawn at 14x14, no fill, `currentColor` stroke at 1.5 with
 * round caps and joins, so the CSS colours it through `color`.
 */
function buildIcon(paths: readonly string[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const d of paths) {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.5');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    svg.appendChild(path);
  }
  return svg;
}

/**
 * Build a file:// URL for a LOCAL absolute path, encoding spaces and other
 * characters so the webview can load it. Windows separators are normalised to
 * forward slashes first, and a leading '/' is ensured for drive-less paths.
 */
function fileUrl(p: string): string {
  let path = p.replace(/\\/g, '/');
  if (!path.startsWith('/')) {
    path = '/' + path;
  }
  return 'file://' + encodeURI(path);
}
