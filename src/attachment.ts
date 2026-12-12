import './attachment.css';
import { ATTACHMENT_CLIP_SVG, PREV_RESP_ARROW_SVG } from './icons';

/**
 * Pasted-image attachments for chat boxes.
 *
 * Everything attachment-related lives here so the renderer only has to create a
 * state (createAttachmentState), register it for a model (registerAttachment)
 * and feed clipboard paste events to handleImagePaste.
 *
 * Images pasted into a chat box are captured, converted to base64 and listed in
 * an 'Images' popover at the right end of the controls bar. NOTE: sending them
 * is NOT wired up yet - the base64 payloads are collected and exposed via
 * getPastedImages() / window.pastedImages so the send/IPC path can pick them up
 * in a later step.
 */

/**
 * Hard limit on the number of pasted images that can be attached to one chat
 * box. Mirrors the agent/model limit (MAX_ATTACHMENTS in src/core/model.ts) so
 * the UI rejects extras rather than silently dropping them later.
 */
export const MAX_ATTACHMENTS = 5;

/** One image pasted into a chat box, parsed and ready to be sent. */
export interface PastedImage {
  /** Display/file name, e.g. 'pasted-image-1.png'. */
  name: string;
  /** MIME type, e.g. 'image/png'. */
  mimeType: string;
  /** Size of the original blob in bytes. */
  size: number;
  /** Raw base64 payload (no `data:` prefix) for sending as bytes later. */
  base64: string;
  /** Full `data:` URL, used for the thumbnail preview. */
  dataUrl: string;
  /** Optional object URL, revoked when the attachment is removed. */
  objectUrl?: string;
  /**
   * Full path this attachment was dragged in FROM (a Files-tab row), or
   * undefined for one pasted from the clipboard. Used to recognise a repeated
   * drop of the same file so the same picture is never attached twice.
   */
  sourcePath?: string;
}

/**
 * Pending image attachments for ONE model's chat box.
 * `items` holds the parsed images (base64 payloads included); `btn` is the
 * 'Images' control at the right end of the controls bar and `popup` is the
 * popover it toggles, which lists the pending images (one row per image).
 */
export interface AttachmentState {
  items: PastedImage[];
  /** The attachment icon button above the chat box (disabled while nothing is pending). */
  btn: HTMLButtonElement;
  /**
   * Small counter in the button's top-right corner showing how many images are
   * pending. Hidden while the list is empty.
   */
  badge: HTMLElement;
  /** The popover listing the pending images (shown/hidden by `btn`). */
  popup: HTMLElement;
  /** The scrolling list inside the popover holding one row per image. */
  list: HTMLElement;
  /** The 'Clear all' button in the popover footer. */
  clearBtn: HTMLButtonElement;
}

// Pending pasted images per model name, so each tab keeps its own state.
const attachmentsByModel = new Map<string, AttachmentState>();

// The model whose tab is currently in focus. Maintained by the renderer via
// setActiveModelName() so getPastedImages()/clearPastedImages() can default to
// it without importing renderer state.
let activeModelName: string | null = null;

/** Tell the module which model's tab is in focus (call on every tab switch). */
export function setActiveModelName(name: string | null): void {
  activeModelName = name;
}

/** Human-readable byte size, e.g. '512 B', '12.3 KB', '1.4 MB'. */
export function formatBytes(bytes: number): string {
  if (!bytes || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/** File extension for a MIME type, used to build a sensible paste name. */
export function extensionForMime(mimeType: string): string {
  const type = (mimeType || '').toLowerCase();
  if (type === 'image/jpeg') return 'jpg';
  if (type === 'image/svg+xml') return 'svg';
  const sub = type.split('/')[1] || '';
  const cleaned = sub.replace(/[^a-z0-9]/g, '');
  return cleaned || 'png';
}

/** Convert an ArrayBuffer to raw base64, chunked to avoid arg-length limits. */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, i + chunk);
    binary += String.fromCharCode.apply(null, Array.from(slice) as any);
  }
  return btoa(binary);
}

/** Read a Blob/File's bytes as raw base64 (no `data:` prefix). */
export async function blobToBase64(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  return arrayBufferToBase64(buffer);
}

/** Read a Blob/File as a full `data:` URL via FileReader. */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read pasted image'));
    reader.readAsDataURL(blob);
  });
}

/** Release any object URL held by an attachment (never throws). */
export function revokeAttachment(img: PastedImage): void {
  if (img.objectUrl) {
    try {
      URL.revokeObjectURL(img.objectUrl);
    } catch {
      /* already revoked */
    }
    img.objectUrl = undefined;
  }
}

/** Parse one pasted File/Blob into a PastedImage (base64 + data URL). */
export async function fileToPastedImage(file: Blob, index: number): Promise<PastedImage> {
  const mimeType = file.type || 'image/png';
  const named = file as File;
  const name = (named.name && named.name.length > 0)
    ? named.name
    : `pasted-image-${index + 1}.${extensionForMime(mimeType)}`;
  const [base64, dataUrl] = await Promise.all([blobToBase64(file), blobToDataUrl(file)]);
  return { name, mimeType, size: file.size, base64, dataUrl };
}

/** Redraw a chat box's attachment UI from its current attachment list. */
export function renderAttachments(state: AttachmentState): void {
  if (!state || !state.list || !state.popup) return;
  state.list.innerHTML = '';

  for (const img of state.items) {
    const item = document.createElement('div');
    item.className = 'attachment-item';
    item.title = img.name;

    const thumb = document.createElement('img');
    thumb.className = 'attachment-thumb';
    thumb.src = img.dataUrl;
    thumb.alt = img.name;

    const meta = document.createElement('div');
    meta.className = 'attachment-meta';

    const name = document.createElement('span');
    name.className = 'attachment-name';
    name.textContent = img.name;

    const size = document.createElement('span');
    size.className = 'attachment-size';
    size.textContent = formatBytes(img.size);

    meta.appendChild(name);
    meta.appendChild(size);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'attachment-remove';
    remove.textContent = '×';
    remove.title = `Remove ${img.name}`;
    remove.addEventListener('click', () => removeAttachment(state, img));

    item.appendChild(thumb);
    item.appendChild(meta);
    item.appendChild(remove);
    state.list.appendChild(item);
  }

  // Gray out the 'Images' button while nothing is pending, and keep its
  // tooltip in sync with the number of attached images.
  const count = state.items.length;
  if (state.btn) {
    state.btn.disabled = count === 0;
    state.btn.title = count === 0
      ? 'No pasted attachments'
      : `${count} pasted image${count === 1 ? '' : 's'}`;
  }
  state.clearBtn.disabled = count === 0;

  // Mirror the count in the small badge on the icon button so the pending
  // images stay visible at a glance even while the popover is closed.
  if (state.badge) {
    state.badge.textContent = String(count);
    state.badge.classList.toggle('hidden', count === 0);
  }

  // Close the popover ONLY when the list just became empty. Otherwise leave
  // its open/closed state alone so removing one image keeps the popover open
  // for the next removal.
  if (count === 0 && state.popup) {
    state.popup.classList.add('hidden');
  }
}

/** Remove ONE pending attachment and redraw the UI. */
export function removeAttachment(state: AttachmentState, img: PastedImage): void {
  if (!state) return;
  revokeAttachment(img);
  const idx = state.items.indexOf(img);
  if (idx >= 0) state.items.splice(idx, 1);
  renderAttachments(state);
}

/** Drop ALL pending attachments for a chat box. */
export function clearAttachments(state: AttachmentState): void {
  if (!state) return;
  for (const img of state.items) revokeAttachment(img);
  state.items.length = 0;
  renderAttachments(state);
}

/**
 * Show/hide a chat box's attachment popover.
 * Opening is refused while no image is pending (the 'Images' button is
 * disabled in that state anyway); closing is always allowed.
 */
/**
 * Move the popover so it sits DIRECTLY ABOVE its own icon button.
 *
 * The popover is appended to .input-area (the full-width chat box) while the
 * button lives in the top-left tool row, so the static `left: 0` in the CSS
 * would pin the card to the far LEFT edge of the screen instead of above the
 * button that opened it. This mirrors positionPrevRespIdPopup(): we measure
 * the button inside the popover's offsetParent and shift the card's left edge
 * to match, clamping it so the 320px card never spills outside the chat box.
 * Vertical placement stays in CSS (`bottom: calc(100% + 8px)`).
 */
function positionAttachmentPopup(state: AttachmentState): void {
  const popup = state.popup;
  const btn = state.btn;
  if (!popup || !btn) {
    return;
  }

  const parent = (popup.offsetParent as HTMLElement | null) ?? document.body;
  const parentRect = parent.getBoundingClientRect();
  const btnRect = btn.getBoundingClientRect();

  // `left` is measured from the offsetParent's padding box.
  const originLeft = parentRect.left + (parent.clientLeft || 0);
  const maxLeft = Math.max(0, parent.clientWidth - popup.offsetWidth);

  let left = btnRect.left - originLeft;
  if (left > maxLeft) {
    left = maxLeft;
  }
  if (left < 0) {
    left = 0;
  }
  popup.style.left = left + 'px';
}

/**
 * Show/hide a chat box's attachment popover.
 * Opening is refused while no image is pending (the 'Images' button is
 * disabled in that state anyway); closing is always allowed.
 */
export function toggleAttachmentPopup(state: AttachmentState): void {
  if (!state || !state.popup) return;
  const isHidden = state.popup.classList.contains('hidden');
  if (isHidden && state.items.length === 0) return;
  state.popup.classList.toggle('hidden');
  if (isHidden) {
    // Anchor the card directly above ITS button, matching the previous
    // response id popover. It must happen AFTER the 'hidden' class is
    // removed, otherwise offsetWidth is 0 and the clamp maths would be wrong.
    positionAttachmentPopup(state);
  }
}

/**
 * Shared helper: append image blobs to a chat box's attachment list, enforcing
 * the MAX_ATTACHMENTS hard limit. Used by both the paste handler and the
 * drag-and-drop handler so the limit is enforced in exactly one place.
 */
export async function addImageFiles(files: Blob[], state: AttachmentState): Promise<void> {
  if (!state || files.length === 0) return;
  // Enforce the hard UI limit: only the first MAX_ATTACHMENTS images are
  // accepted; any extras are ignored (with a single warning). The agent/model
  // layer applies the same cap, so nothing is silently lost downstream.
  let skipped = 0;
  for (const file of files) {
    if (state.items.length >= MAX_ATTACHMENTS) {
      skipped += 1;
      continue;
    }
    try {
      const img = await fileToPastedImage(file, state.items.length);
      state.items.push(img);
    } catch (err) {
      console.error('[axle] Failed to read image:', err);
    }
  }
  if (skipped > 0) {
    console.warn(`[axle] Attachment limit reached (max ${MAX_ATTACHMENTS}); ${skipped} extra image(s) were ignored.`);
  }
  renderAttachments(state);
}

/**
 * Capture images pasted into a chat box.
 *
 * The browser's default paste behavior is prevented ONLY when the clipboard
 * actually contains at least one image, so a normal TEXT paste still flows
 * into the textarea untouched.
 */
export async function handleImagePaste(ev: ClipboardEvent, state: AttachmentState): Promise<void> {
  if (!state) return;
  const data = ev.clipboardData;
  if (!data) return;

  const files: Blob[] = [];

  // Preferred path: clipboardData.items carries kind/type metadata.
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }

  // Fallback: clipboardData.files (some platforms only populate this).
  if (files.length === 0) {
    for (const file of Array.from(data.files ?? [])) {
      if (file.type.startsWith('image/')) files.push(file);
    }
  }

  if (files.length === 0) return; // No image: let the normal text paste happen.

  ev.preventDefault();
  await addImageFiles(files, state);
}

/**
 * Capture images DRAGGED onto a chat box (drag-and-drop). The dropped images
 * are COPIED into the attachment list using the same pipeline as paste, so a
 * drag behaves exactly like a paste. preventDefault stops the browser from
 * navigating to the dropped file; when the drag carries no image the default
 * behavior is left untouched.
 */
export async function handleImageDrop(ev: DragEvent, state: AttachmentState): Promise<void> {
  if (!state) return;
  const data = ev.dataTransfer;
  if (!data) return;

  const files: Blob[] = [];
  for (const file of Array.from(data.files ?? [])) {
    if (file.type.startsWith('image/')) files.push(file);
  }

  if (files.length === 0) return; // No image: allow default drop behavior.

  ev.preventDefault();
  await addImageFiles(files, state);
}

/* ============================================================
   Images dragged in FROM the Files tab
   ------------------------------------------------------------
   A Files-tab row is a plain DOM element in THIS renderer, so a drag started
   there carries no File object at all: browsers only expose real bytes for a
   drag that began in the OS file manager. What the row CAN carry is its PATH,
   under a private MIME type this module owns. The drop handler below turns
   that path back into bytes through axle.readImageFile - the same bridge the
   'View' dialog uses, so LOCAL files and ssh:// paths both work - and then
   feeds the picture into the SAME attachment list a paste fills.
   ============================================================ */

/**
 * Custom MIME marking a drag that carries a FILES-TAB image path.
 *
 * The payload is the entry's full path (local or ssh://). It is kept apart
 * from the Files tab's MOVE MIME so a drop on the chat box can never be read
 * as a relocation request, and a drop on a folder can never be read as an
 * attachment.
 */
export const FILES_IMAGE_DRAG_MIME = 'application/x-axle-image-entry';

/**
 * Extensions treated as attachable pictures.
 *
 * Mirrors the raster list IMAGE_EXTENSION_MIME_MAP in src/common/common.ts
 * (plus SVG, which main serves through the same image reader), so a row the
 * Files tab offers for dragging is exactly a row this path can read back.
 */
const IMAGE_ATTACHMENT_EXTENSIONS = new Set<string>([
  '.png', '.apng', '.jpg', '.jpeg', '.jpe', '.jfif', '.gif', '.bmp',
  '.webp', '.tif', '.tiff', '.ico', '.cur', '.avif', '.heic', '.heif',
  '.svg'
]);

/** Lower-cased extension of a path or file name, dot included ('' when none). */
function attachmentExtensionOf(filePath: string): string {
  const base = (filePath || '').split(/[\\/]/).pop() || filePath || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) {
    return '';
  }
  return base.slice(dot).toLowerCase();
}

/** True when `filePath` names a picture the attachment path can read back. */
export function isImageFileName(filePath: string): boolean {
  return IMAGE_ATTACHMENT_EXTENSIONS.has(attachmentExtensionOf(filePath));
}

/** Final path segment, used as the attachment's display name. */
function attachmentBaseName(filePath: string): string {
  const base = (filePath || '').split(/[\\/]/).pop();
  return base || 'image';
}

/**
 * True when this drag carries a FILES-TAB image path.
 *
 * getData() is BLOCKED during dragover (protected mode), so - exactly like the
 * Files tab's own move check - the TYPE list is all a drop target may inspect
 * before the drop actually happens.
 */
export function isFilesImageDrag(ev: DragEvent): boolean {
  const dt = ev.dataTransfer;
  if (!dt) {
    return false;
  }
  const types = dt.types ? Array.from(dt.types) : [];
  return types.indexOf(FILES_IMAGE_DRAG_MIME) >= 0;
}

/** Read the dragged image's path from a completed drop ('' when absent). */
function draggedImagePath(ev: DragEvent): string {
  const dt = ev.dataTransfer;
  if (!dt) {
    return '';
  }
  try {
    return dt.getData(FILES_IMAGE_DRAG_MIME) || '';
  } catch {
    return '';
  }
}

/** Size in bytes of a base64 payload, computed without decoding it. */
function base64ByteSize(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
}

/**
 * Attach ONE image addressed by its PATH (a Files-tab drop).
 *
 * The bytes are read by MAIN through axle.readImageFile, so a LOCAL path and an
 * ssh:// path share one code path. The same file is never attached twice:
 * `sourcePath` records where the picture came from and a repeat drop of that
 * path is a no-op. Returns true when the attachment list grew.
 */
export async function addImageFromPath(
  filePath: string,
  state: AttachmentState,
  modelName?: string
): Promise<boolean> {
  if (!state || !filePath) {
    return false;
  }

  // A picture already attached from this exact path is not duplicated, so
  // dropping the same row twice (or dragging it in after a paste) is harmless.
  if (state.items.some((img) => img.sourcePath === filePath)) {
    return false;
  }

  if (state.items.length >= MAX_ATTACHMENTS) {
    console.warn(`[axle] Attachment limit reached (max ${MAX_ATTACHMENTS}); "${filePath}" was ignored.`);
    return false;
  }

  const axle = (window as unknown as {
    axle?: {
      readImageFile?: (
        p: string,
        m?: string
      ) => Promise<{ ok: boolean; base64?: string; mimeType?: string; error?: string }>;
    };
  }).axle;
  if (!axle || typeof axle.readImageFile !== 'function') {
    console.error('[axle] Cannot read the dropped image: the application bridge is not ready.');
    return false;
  }

  let result: { ok: boolean; base64?: string; mimeType?: string; error?: string };
  try {
    result = await axle.readImageFile(filePath, modelName);
  } catch (err) {
    console.error('[axle] Failed to read the dropped image:', err);
    return false;
  }
  if (!result || !result.ok || !result.base64 || !result.mimeType) {
    console.error('[axle] Failed to read the dropped image:', result ? result.error : 'no result');
    return false;
  }

  const base64 = result.base64;
  state.items.push({
    name: attachmentBaseName(filePath),
    mimeType: result.mimeType,
    size: base64ByteSize(base64),
    base64,
    dataUrl: 'data:' + result.mimeType + ';base64,' + base64,
    sourcePath: filePath,
  });
  renderAttachments(state);
  return true;
}

/**
 * Capture an image DRAGGED IN FROM THE FILES TAB.
 *
 * Returns true when the drag was OURS, so the caller knows the gesture was
 * consumed. preventDefault stops the browser from doing anything default with
 * the dropped path; a drag that is not a Files-tab image is left completely
 * untouched, so the OS-file handler (handleImageDrop) still sees it.
 */
export async function handleImagePathDrop(
  ev: DragEvent,
  state: AttachmentState,
  modelName?: string
): Promise<boolean> {
  if (!state) {
    return false;
  }
  if (!isFilesImageDrag(ev)) {
    return false;
  }
  ev.preventDefault();
  const path = draggedImagePath(ev);
  if (!path) {
    return true;
  }
  await addImageFromPath(path, state, modelName);
  return true;
}

/** Pending pasted images for a model (defaults to the active one). */
export function getPastedImages(modelName?: string): PastedImage[] {
  const name = modelName ?? activeModelName ?? undefined;
  const state = name ? attachmentsByModel.get(name) : undefined;
  return state ? state.items.slice() : [];
}

/** Drop every pending pasted image for a model (defaults to the active one). */
export function clearPastedImages(modelName?: string): void {
  const name = modelName ?? activeModelName ?? undefined;
  const state = name ? attachmentsByModel.get(name) : undefined;
  if (state) clearAttachments(state);
}

/**
 * Build the 'Images' button + popover DOM (list + footer + 'Clear all') and
 * return the new state together with the two nodes to insert into the controls
 * bar. The caller appends `button` and `popup` and keeps `state`.
 */
export function createAttachmentState(): { state: AttachmentState; button: HTMLButtonElement; popup: HTMLElement } {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'attachment-btn';
  btn.title = 'No pasted attachments';
  btn.disabled = true;

  // The button is an ICON button (paperclip) so it lines up with the other
  // chat-input tool icons; the count of pending images is shown as a small
  // badge in its top-right corner instead of in the label text.
  btn.innerHTML = ATTACHMENT_CLIP_SVG;

  const badge = document.createElement('span');
  badge.className = 'attachment-badge hidden';
  btn.appendChild(badge);

  const popup = document.createElement('div');
  popup.className = 'attachment-popup hidden';

  const list = document.createElement('div');
  list.className = 'attachment-list';

  const footer = document.createElement('div');
  footer.className = 'attachment-popup-footer';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'attachment-clear';
  clearBtn.textContent = 'Clear all';
  clearBtn.title = 'Remove all pasted attachments';
  clearBtn.disabled = true;

  footer.appendChild(clearBtn);
  popup.appendChild(list);
  popup.appendChild(footer);

  const state: AttachmentState = { items: [], btn, badge, popup, list, clearBtn };

  // stopPropagation keeps the module-level outside-click handler from
  // immediately re-closing the popover the button just opened.
  btn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    toggleAttachmentPopup(state);
  });
  clearBtn.addEventListener('click', () => clearAttachments(state));

  // Keep the module's default-model lookup for this tab in sync even before
  // the first explicit setActiveModelName() call.
  if (activeModelName && !attachmentsByModel.has(activeModelName)) {
    renderAttachments(state);
  }

  return { state, button: btn, popup };
}

/** Register a model's attachment state so the module can resolve it by name. */
export function registerAttachment(modelName: string, state: AttachmentState): void {
  if (!modelName) return;
  attachmentsByModel.set(modelName, state);
}

/** Forget a model's attachment state (its panel/DOM was destroyed). */
export function disposeAttachment(modelName: string): void {
  const state = attachmentsByModel.get(modelName);
  if (state) {
    // Release any object URLs before dropping the reference.
    for (const img of state.items) revokeAttachment(img);
    state.items.length = 0;
  }
  attachmentsByModel.delete(modelName);
}

/** Forget EVERY model's attachment state (all panels are being rebuilt). */
export function clearAllAttachments(): void {
  for (const modelName of Array.from(attachmentsByModel.keys())) {
    disposeAttachment(modelName);
  }
}

// Expose the pending attachments as `window.pastedImages` so a later send/IPC
// step can read the base64 payloads without importing this module.
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'pastedImages', {
    configurable: true,
    get: () => getPastedImages(),
  });
}

// One shared outside-click listener dismisses any OPEN attachment popover when
// the click lands outside that popover and outside its own 'Images' button.
// (The button itself stopPropagates its click so opening is never undone.)
document.addEventListener('click', (ev: MouseEvent) => {
  const target = ev.target as Node | null;
  for (const state of attachmentsByModel.values()) {
    if (!state || !state.popup || !state.btn) continue;
    if (state.popup.classList.contains('hidden')) continue;
    if (state.popup.contains(target)) continue;
    if (state.btn.contains(target)) continue;
    state.popup.classList.add('hidden');
  }
});

/* ============================================================
   'Previous response id' control (Responses API chaining)
   ------------------------------------------------------------
   A second ICON button in the chat box's top-left tool row, right next to the
   paperclip. Clicking it opens a small popover with ONE text input where the
   user pastes a previous response id (e.g. 'resp_abc123'). The value travels
   renderer -> preload -> main -> agent.talk on send (see doSend in
   renderer.ts) and is CLEARED once the message has been sent, so the next send
   starts a fresh conversation unless the user enters an id again.
   ============================================================ */

/** One chat box's 'previous response id' control. */
export interface PrevRespIdState {
  /** The icon button in the tool row. */
  btn: HTMLButtonElement;
  /** The popover holding the input (shown/hidden by `btn`). */
  popup: HTMLElement;
  /** The text input where the id is typed/pasted. */
  input: HTMLInputElement;
  /** Small 'an id is set' dot in the button's top-right corner. */
  dot: HTMLElement;
  /** The 'Clear' button in the popover footer. */
  clearBtn: HTMLButtonElement;
  /**
   * Whether this model can actually USE a previous response id, i.e. whether
   * it talks to the Responses API. When false the icon button still opens the
   * popover (so the feature is discoverable), but the input is disabled and
   * nothing can be typed into it.
   */
  enabled: boolean;
}

// Per-model control state, so each tab keeps its own previous response id.
const prevRespByModel = new Map<string, PrevRespIdState>();

/** True when the state currently holds a non-empty id. */
export function hasPrevRespId(state: PrevRespIdState): boolean {
  return !!state && state.input.value.trim().length > 0;
}

/**
 * Sync the button, its dot and the footer with the input's current value.
 * Called on every keystroke and after set/clear, so the UI always mirrors the
 * real state (accent tint + dot only while an id is present).
 */
export function refreshPrevRespId(state: PrevRespIdState): void {
  if (!state) return;
  const enabled = state.enabled !== false;
  const has = enabled && hasPrevRespId(state);
  state.btn.classList.toggle('prev-resp-active', has);
  if (!enabled) {
    state.btn.title = 'Previous response id (model does not use the Responses API)';
  } else {
    state.btn.title = has
      ? `Previous response id: ${state.input.value.trim()}`
      : 'Set a previous response id';
  }
  // The Clear button only makes sense when an id can actually be held.
  state.clearBtn.disabled = !has || !enabled;
  if (state.dot) state.dot.classList.toggle('hidden', !has);
}

/** Programmatically set the id (does not send anything). */
export function setPrevRespId(state: PrevRespIdState, id: string): void {
  // A model that does not use the Responses API can never hold an id.
  if (!state || state.enabled === false) return;
  state.input.value = id ?? '';
  refreshPrevRespId(state);
}

/** Clear the id (called after a send, and by the popover's 'Clear' button). */
export function clearPrevRespId(state: PrevRespIdState): void {
  if (!state) return;
  state.input.value = '';
  refreshPrevRespId(state);
}

/**
 * Move the popover so it sits DIRECTLY ABOVE its own icon button.
 *
 * The popover is appended to .input-area (the full-width chat box) while the
 * button lives in the top-left tool row, so the static `left: 0` in the CSS
 * would pin the card to the far LEFT edge of the screen instead of above the
 * button that opened it. Here we measure the button inside the popover's
 * offsetParent and shift the card's left edge to match, clamping it so the
 * 320px card never spills outside the chat box. Vertical placement stays in
 * CSS (`bottom: calc(100% + 8px)`), which already floats it above the box.
 */
function positionPrevRespIdPopup(state: PrevRespIdState): void {
  const popup = state.popup;
  const btn = state.btn;
  if (!popup || !btn) {
    return;
  }

  const parent = (popup.offsetParent as HTMLElement | null) ?? document.body;
  const parentRect = parent.getBoundingClientRect();
  const btnRect = btn.getBoundingClientRect();

  // `left` is measured from the offsetParent's padding box.
  const originLeft = parentRect.left + (parent.clientLeft || 0);
  const maxLeft = Math.max(0, parent.clientWidth - popup.offsetWidth);

  let left = btnRect.left - originLeft;
  if (left > maxLeft) {
    left = maxLeft;
  }
  if (left < 0) {
    left = 0;
  }
  popup.style.left = left + 'px';
}

/**
 * Show/hide the popover. Opening focuses and selects the current id — but only
 * when the control is ENABLED: for a model that does not use the Responses API
 * the popover still opens (so the feature is discoverable), it just has no
 * editable field to focus.
 */
export function togglePrevRespIdPopup(state: PrevRespIdState): void {
  if (!state || !state.popup) return;
  const isHidden = state.popup.classList.contains('hidden');
  state.popup.classList.toggle('hidden');
  if (isHidden) {
    // Anchor the card directly above ITS button. It must happen AFTER the
    // 'hidden' class is removed, otherwise offsetWidth is 0 and the clamp
    // maths would be wrong.
    positionPrevRespIdPopup(state);
  }
  if (isHidden && state.enabled !== false) {
    state.input.focus();
    state.input.select();
  } else {
    // Closing the popover takes its menu with it, so no orphan child and no
    // dismissal listener outlives the popover.
    hidePrevRespMenu();
  }
}

/* ---- Copy / Cut / Paste menu for the id field ------------------------------
   The popover holds a NATIVE <input type="text">, so Ctrl+C / Ctrl+X / Ctrl+V
   already work: those are Chromium's own editing commands and nothing in this
   app intercepts them (no global keydown handler swallows c/x/v -- the chat
   renderer's document listener only watches for Escape to close the image
   overlay).

   What was genuinely MISSING is the right-click menu: an Electron page has no
   built-in context menu, so a right click on the id did nothing at all. The
   menu below restores exactly the three editing actions the field needs and
   nothing more.

   It is ONE shared instance, appended INSIDE the popover -- so the popover's
   outside-click handler (which only closes when the click lands outside the
   popup) never dismisses the popover while the user is picking a menu item --
   and absolutely positioned against it. Every dismissal listener is torn down
   when it closes. */

let prevRespMenuEl: HTMLElement | null = null;
let prevRespMenuCleanup: (() => void) | null = null;

/**
 * Remove the menu, if any, and detach its dismissal listeners.
 *
 * @returns true when a menu was actually open, so the caller (the Escape key)
 *   can tell 'the Escape closed the menu' from 'the Escape should close the
 *   popover'.
 */
export function hidePrevRespMenu(): boolean {
  const wasOpen = !!prevRespMenuEl;
  if (prevRespMenuCleanup) {
    prevRespMenuCleanup();
    prevRespMenuCleanup = null;
  }
  if (prevRespMenuEl && prevRespMenuEl.parentNode) {
    prevRespMenuEl.parentNode.removeChild(prevRespMenuEl);
  }
  prevRespMenuEl = null;
  return wasOpen;
}

/**
 * The field's current selection. An <input> keeps its selection in
 * selectionStart/selectionEnd (window.getSelection() does NOT see inside a
 * form field), which is also why the menu reads it here instead of from the
 * document selection.
 */
function prevRespSelection(input: HTMLInputElement): {
  start: number;
  end: number;
  text: string;
} {
  const start = input.selectionStart ?? 0;
  const end = input.selectionEnd ?? 0;
  return { start, end, text: end > start ? input.value.slice(start, end) : '' };
}

/** Write text to the clipboard (async Clipboard API, execCommand fallback). */
async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) return false;
  const nav = navigator as Navigator & { clipboard?: { writeText(t: string): Promise<void> } };
  if (nav.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to the legacy path below.
    }
  }

  // Legacy fallback: a throwaway textarea the browser can copy FROM.
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.top = '-1000px';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

/** Read the clipboard (async Clipboard API only; null when unavailable). */
async function readClipboardText(): Promise<string | null> {
  const nav = navigator as Navigator & { clipboard?: { readText(): Promise<string> } };
  if (!nav.clipboard || typeof nav.clipboard.readText !== 'function') return null;
  try {
    return await nav.clipboard.readText();
  } catch {
    // Reading needs permission / a user gesture: the caller falls back.
    return null;
  }
}

/**
 * Replace the field's selected range with `text` (empty = delete) and put the
 * caret after the insertion. Dispatching 'input' keeps the button, its dot and
 * the Clear button in sync through the existing listener.
 */
function replacePrevRespSelection(state: PrevRespIdState, text: string): void {
  const input = state.input;
  const { start, end } = prevRespSelection(input);
  input.value = input.value.slice(0, start) + text + input.value.slice(end);
  const caret = start + text.length;
  input.focus();
  try {
    input.setSelectionRange(caret, caret);
  } catch {
    // setSelectionRange can throw on some input types; the value is already set.
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Open the Copy / Cut / Paste menu at the pointer, clamped inside the popover.
 *
 * Entries that cannot apply are DISABLED rather than hidden, so the menu always
 * shows the same three actions: Copy and Cut need a selection, and everything
 * needs an editable (enabled) field.
 */
function showPrevRespMenu(state: PrevRespIdState, ev: MouseEvent): void {
  hidePrevRespMenu();
  if (!state || state.enabled === false || state.input.disabled) return;

  const input = state.input;
  const hasSelection = prevRespSelection(input).text.length > 0;

  const menu = document.createElement('div');
  menu.className = 'prev-resp-menu';
  menu.setAttribute('role', 'menu');

  const addItem = (label: string, hint: string, enabled: boolean, action: () => void): void => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'prev-resp-menu-item';
    item.textContent = label;
    item.title = hint;
    item.setAttribute('role', 'menuitem');
    if (!enabled) {
      item.disabled = true;
      item.classList.add('disabled');
    } else {
      item.addEventListener('click', (e: MouseEvent) => {
        e.stopPropagation();
        hidePrevRespMenu();
        action();
      });
    }
    menu.appendChild(item);
  };

  addItem(
    'Copy',
    hasSelection ? 'Copy the selected text' : 'Select part of the id first',
    hasSelection,
    () => {
      void writeClipboardText(prevRespSelection(input).text);
    }
  );

  addItem(
    'Cut',
    hasSelection ? 'Cut the selected text' : 'Select part of the id first',
    hasSelection,
    () => {
      const text = prevRespSelection(input).text;
      if (!text) return;
      void writeClipboardText(text);
      replacePrevRespSelection(state, '');
    }
  );

  addItem(
    'Paste',
    'Paste the clipboard content into the id',
    true,
    () => {
      void (async () => {
        const text = await readClipboardText();
        if (text !== null) {
          replacePrevRespSelection(state, text);
          return;
        }
        // Clipboard read refused: let the browser paste into the focused field.
        input.focus();
        try {
          document.execCommand('paste');
        } catch {
          // Nothing else to try; the keyboard shortcut still works.
        }
        refreshPrevRespId(state);
      })();
    }
  );

  state.popup.appendChild(menu);
  prevRespMenuEl = menu;

  // Position at the pointer, relative to the popover (the menu is absolutely
  // positioned inside it) and clamped so it never spills out of the popover.
  const popupRect = state.popup.getBoundingClientRect();
  const menuRect = menu.getBoundingClientRect();
  const pad = 4;
  let left = ev.clientX - popupRect.left;
  let top = ev.clientY - popupRect.top;
  if (left + menuRect.width > popupRect.width - pad) {
    left = popupRect.width - menuRect.width - pad;
  }
  if (top + menuRect.height > popupRect.height - pad) {
    top = popupRect.height - menuRect.height - pad;
  }
  menu.style.left = Math.max(pad, left) + 'px';
  menu.style.top = Math.max(pad, top) + 'px';

  // Dismiss on an outside press, Escape, a scroll, a resize or a lost focus.
  // The outside press is watched on Mousedown so the menu disappears as soon as
  // the user starts interacting elsewhere, not one click later.
  const onDown = (e: MouseEvent): void => {
    if (prevRespMenuEl && !prevRespMenuEl.contains(e.target as Node)) hidePrevRespMenu();
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    // Consume the Escape so the input's own handler does not ALSO close the
    // popover: the first Escape closes the menu, the next one the popover.
    if (hidePrevRespMenu()) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const onAway = (): void => {
    hidePrevRespMenu();
  };
  document.addEventListener('mousedown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('scroll', onAway, true);
  window.addEventListener('resize', onAway, false);
  window.addEventListener('blur', onAway, false);

  prevRespMenuCleanup = () => {
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('scroll', onAway, true);
    window.removeEventListener('resize', onAway, false);
    window.removeEventListener('blur', onAway, false);
  };
}

/**
 * Build the 'previous response id' button + popover DOM and return the new
 * state together with the two nodes to insert into the chat box. The caller
 * appends `button` to the tool row and `popup` to .input-area.
 */
export function createPrevRespIdState(options?: { enabled?: boolean }): {
  state: PrevRespIdState;
  button: HTMLButtonElement;
  popup: HTMLElement;
} {
  // A model that does not use the Responses API has no use for this id, so its
  // input is rendered disabled (the button still opens the popover, which then
  // explains why the field cannot be edited).
  const enabled = options?.enabled !== false;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'prev-resp-btn';
  btn.title = 'Set a previous response id';

  // Reply-arrow glyph: reads as 'continue from an earlier response'.
  btn.innerHTML = PREV_RESP_ARROW_SVG;

  const dot = document.createElement('span');
  dot.className = 'prev-resp-dot hidden';
  btn.appendChild(dot);

  const popup = document.createElement('div');
  popup.className = 'prev-resp-popup hidden';
  if (!enabled) popup.classList.add('prev-resp-disabled');

  const label = document.createElement('label');
  label.className = 'prev-resp-label';
  label.textContent = 'Previous response id';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'prev-resp-input';
  input.placeholder = 'resp_...';
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.setAttribute('aria-label', 'Previous response id');
  // The icon stays clickable either way; only the FIELD is shut off when the
  // model cannot use a previous response id.
  input.disabled = !enabled;

  const hint = document.createElement('p');
  hint.className = 'prev-resp-hint';
  hint.textContent = enabled
    ? 'Chains this message to an earlier response (Responses API). Cleared after sending.'
    : 'Unavailable: this model does not use the Responses API.';

  const footer = document.createElement('div');
  footer.className = 'prev-resp-footer';

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'prev-resp-clear';
  clearBtn.textContent = 'Clear';
  clearBtn.title = 'Remove the previous response id';
  clearBtn.disabled = true;

  footer.appendChild(clearBtn);

  const field = document.createElement('div');
  field.className = 'prev-resp-field';
  field.appendChild(label);
  field.appendChild(input);

  popup.appendChild(field);
  popup.appendChild(hint);
  popup.appendChild(footer);

  const state: PrevRespIdState = { btn, popup, input, dot, clearBtn, enabled };
  // Prime the button title / dot / Clear state so they are correct before the
  // popover is ever opened.
  refreshPrevRespId(state);

  // stopPropagation keeps the module-level outside-click handler below from
  // immediately re-closing the popover the button just opened.
  btn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    togglePrevRespIdPopup(state);
  });
  input.addEventListener('input', () => refreshPrevRespId(state));

  // Right-click offers Copy / Cut / Paste. An Electron page has NO built-in
  // context menu, which is why right-clicking the id used to do nothing at all.
  // preventDefault is only taken when the field is editable: a disabled field
  // must keep whatever default the platform gives it.
  input.addEventListener('contextmenu', (e: MouseEvent) => {
    if (state.enabled === false || input.disabled) return;
    e.preventDefault();
    e.stopPropagation();
    showPrevRespMenu(state, e);
  });

  input.addEventListener('keydown', (e: KeyboardEvent) => {
    // The id is only USED when the message is sent, so Enter/Escape just close
    // the popover (and never bubble into the chat box's send handler).
    // When the right-click menu is open, its own capture-phase handler has
    // already consumed Escape -- the first Escape closes the menu, the next one
    // closes the popover.
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hidePrevRespMenu();
      state.popup.classList.add('hidden');
      state.btn.focus();
    }
  });
  clearBtn.addEventListener('click', (e: MouseEvent) => {
    e.stopPropagation();
    clearPrevRespId(state);
    state.input.focus();
  });

  return { state, button: btn, popup };
}

/** Register a model's control state so it can be resolved by name. */
export function registerPrevRespId(modelName: string, state: PrevRespIdState): void {
  if (!modelName) return;
  prevRespByModel.set(modelName, state);
}

/** The previous response id for a model ('' when none is set). */
export function getPrevRespId(modelName?: string): string {
  const name = modelName ?? activeModelName ?? undefined;
  const state = name ? prevRespByModel.get(name) : undefined;
  return state ? state.input.value.trim() : '';
}

/** Forget a model's control state (its panel/DOM was destroyed). */
export function disposePrevRespId(modelName: string): void {
  const state = prevRespByModel.get(modelName);
  if (state) {
    state.input.value = '';
    state.popup.classList.add('hidden');
  }
  // The menu lives INSIDE the popover, so removing the panel would take the
  // element away while its document/window listeners stayed armed. Close it
  // properly here.
  hidePrevRespMenu();
  prevRespByModel.delete(modelName);
}

/** Forget EVERY model's control state (all panels are being rebuilt). */
export function clearAllPrevRespIds(): void {
  for (const modelName of Array.from(prevRespByModel.keys())) {
    disposePrevRespId(modelName);
  }
}

// One shared outside-click listener dismisses any OPEN 'previous response id'
// popover when the click lands outside that popover and outside its own button.
// (The button itself stopPropagates its click so opening is never undone.)
document.addEventListener('click', (ev: MouseEvent) => {
  const target = ev.target as Node | null;
  for (const state of prevRespByModel.values()) {
    if (!state || !state.popup || !state.btn) continue;
    if (state.popup.classList.contains('hidden')) continue;
    if (state.popup.contains(target)) continue;
    if (state.btn.contains(target)) continue;
    state.popup.classList.add('hidden');
  }
});
