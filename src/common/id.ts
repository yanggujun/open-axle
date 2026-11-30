// ---------------------------------------------------------------------------
// Message id generation
// ---------------------------------------------------------------------------
//
// This module deliberately imports NOTHING.
//
// It is shared by the MAIN process (agent, logger, tail, main) AND by the
// sandboxed RENDERER, which builds the chat bubbles. src/common/common.ts
// cannot be used for that: it imports fs / node:path / ssh2 at module top
// level, so pulling it into the renderer bundle fails to resolve. Keeping the
// generator here means one implementation serves both sides.

/**
 * Set once the Math.random fallback is taken, so the downgrade is reported a
 * single time per module instance instead of on every generated id.
 */
let fallbackWarned = false;

/**
 * Harvest `count` random hex digits.
 *
 * The digits come from `crypto.randomUUID()` whenever the runtime exposes
 * WebCrypto (browsers and modern Node both do, which keeps this module free of
 * imports). A UUID string carries TWO digits that are not random at all - the
 * version nibble at index 12 and the variant nibble at index 16 - so those are
 * skipped; the remaining 30 digits are random. Runtimes without WebCrypto fall
 * back to Math.random.
 */
function randomHexDigits(count: number): string {
  const cryptoObj = (globalThis as any).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    const digits = String(cryptoObj.randomUUID()).replace(/-/g, '');
    let fromUuid = '';
    for (let i = 0; i < digits.length && fromUuid.length < count; i += 1) {
      if (i === 12 || i === 16) {
        continue;
      }
      fromUuid += digits[i];
    }
    if (fromUuid.length === count) {
      return fromUuid;
    }
  }
  if (!fallbackWarned) {
    fallbackWarned = true;
    console.warn(
      'id.ts: crypto.randomUUID is unavailable, falling back to Math.random; ' +
      'message ids stay unique but are no longer collision-resistant.'
    );
  }
  let fallback = '';
  while (fallback.length < count) {
    fallback += Math.floor(Math.random() * 16).toString(16);
  }
  return fallback.slice(0, count);
}

/**
 * Generates the id carried by every chat message, user and agent alike.
 *
 * The result is a UUID-shaped string (8-4-4-4-12) in which sort ORDER and
 * UNIQUENESS are decoupled:
 *   - ORDER is carried by the leading timestamp: the first 8 hex digits are
 *     the low 32 bits of Date.now() and the next 4 are its high bits, so ids
 *     are roughly ordered by creation time. Note that the leading low bits
 *     wrap every 2^32 ms (~49.7 days), after which string order is no longer
 *     strictly chronological - the id is an opaque identifier, not a clock.
 *   - UNIQUENESS comes purely from randomness: the remaining 20 hex digits are
 *     taken from `crypto.randomUUID()`, i.e. ~80 bits of cryptographic
 *     randomness (Math.random only as a fallback).
 *
 * There is deliberately NO module-level counter. A counter is monotonic only
 * inside ONE module instance, while this module is instantiated separately in
 * the main process, in the renderer bundle and in any worker thread; those
 * instances each started counting at zero and therefore minted identical ids
 * whenever two of them fired in the same millisecond. Randomness is the only
 * source that stays unique across processes and threads.
 *
 * The version nibble is fixed to '4' and the variant nibble is forced to
 * 8/9/a/b, so the text is always a well-formed v4 UUID.
 */
export function generateMessageId(): string {
  const now = Date.now();
  const hex = (value: number, width: number): string =>
    (value >>> 0).toString(16).padStart(width, '0').slice(-width);
  const tsLow = now >>> 0;                       // low 32 bits of the stamp
  const tsHigh = Math.floor(now / 0x100000000);  // high bits of the stamp

  // 20 random digits: 3 + 1 variant + 3 + 12. The first one seeds the RFC
  // variant nibble (8/9/a/b).
  const rand = randomHexDigits(20);
  const variant = (0x8 | (parseInt(rand[0], 16) & 0x3)).toString(16);
  return (
    hex(tsLow, 8) + '-' +
    hex(tsHigh, 4) + '-' +
    '4' + rand.slice(1, 4) + '-' +
    variant + rand.slice(4, 7) + '-' +
    rand.slice(7, 19)
  );
}
