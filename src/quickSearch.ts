/**
 * quickSearch.ts - the Ctrl+P file search POPUP shown on the main screen.
 *
 * Ctrl+P now works globally, with three meanings depending on what is on
 * screen:
 *
 *   1. the VIEW SPACE is expanded  -> search in its path box
 *   2. the FILES TAB is expanded   -> search in its path box
 *   3. neither is expanded         -> THIS popup
 *
 * Conditions 1 and 2 reuse a path box that is already on screen; condition 3
 * has no box to reuse, so this module pops one up over the main screen. The
 * control itself is still the shared path box (src/pathBox.ts), mounted in its
 * editable-path variant and put straight into SEARCH mode, so the search
 * behaviour (debounced queries, the dropdown, keyboard navigation, Enter to
 * open) is exactly the same as everywhere else in the application.
 *
 * The popup is transient: Escape, a click on the dimmed backdrop, or picking a
 * match all close it and dispose the box.
 */

import { buildPathBox } from './pathBox';
import type { PathBoxHandle } from './pathBox';

/** The live popup, or null when it is closed. */
let current: { overlay: HTMLElement; box: PathBoxHandle } | null = null;

/** The document-level Escape listener installed while the popup is open. */
let escapeListener: ((ev: KeyboardEvent) => void) | null = null;

/** True while the quick search popup is open. */
export function isQuickSearchOpen(): boolean {
  return current !== null;
}

/** Close the popup (idempotent) and dispose the box it mounted. */
export function closeQuickSearch(): void {
  if (!current) return;
  const parts = current;
  current = null;
  if (escapeListener) {
    document.removeEventListener('keydown', escapeListener, true);
    escapeListener = null;
  }
  parts.box.dispose();
  parts.overlay.remove();
}

/**
 * Pop up the file search on the main screen.
 *
 * `onPick` receives the chosen file path AFTER the popup has closed, so the
 * caller can reveal the file without fighting the dialog for focus.
 */
export function openQuickSearch(onPick: (filePath: string) => void): void {
  if (current) {
    // Already open: just put the caret back into the field.
    current.box.enterSearch();
    return;
  }

  const overlay = document.createElement('div');
  overlay.className = 'quick-search-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-label', 'Search for a file');

  const panel = document.createElement('div');
  panel.className = 'quick-search-panel';

  const box = buildPathBox({
    editablePath: true,
    className: 'quick-search-box',
    // A match opens and reveals like any other file request in the app.
    onPick: (filePath: string) => {
      closeQuickSearch();
      onPick(filePath);
    },
    parent: panel
  });

  overlay.appendChild(panel);
  document.body.appendChild(overlay);

  // A click on the dimmed backdrop (not on the panel) dismisses the popup.
  overlay.addEventListener('mousedown', (ev: MouseEvent) => {
    if (ev.target === overlay) closeQuickSearch();
  });

  // CAPTURE phase on document, so Escape is seen BEFORE the path box's own
  // handler (which would only leave search mode and leave the popup behind).
  escapeListener = (ev: KeyboardEvent): void => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    ev.stopPropagation();
    closeQuickSearch();
  };
  document.addEventListener('keydown', escapeListener, true);

  current = { overlay, box };
  // The popup exists to search: start in search mode with the caret ready.
  box.enterSearch();
}
