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

  const onToggleMaximize = (): void => {
    maximized = !maximized;
    dialog.classList.toggle('maximized', maximized);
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
