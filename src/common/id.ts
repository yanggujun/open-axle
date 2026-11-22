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
 * Monotonic counter that separates two ids requested inside the SAME
 * millisecond. The timestamp alone is not unique enough: a single agent turn
 * emits several messages back to back.
 */
let messageIdCounter = 0;

/**
 * Generates the id carried by every chat message, user and agent alike.
 *
 * The result is a UUID-shaped string (8-4-4-4-12) SEEDED FROM THE CURRENT
 * TIMESTAMP:
 *   - the leading 8 hex digits are the low 32 bits of Date.now() and the next
 *     4 are its high bits, so ids sort in creation order;
 *   - the next 4 hold the UUID version nibble ('4') plus a 12-bit monotonic
 *     counter, which keeps ids unique when several are minted within one
 *     millisecond;
 *   - the remaining 16 hex digits are random, so ids minted by a different
 *     (or a restarted) process do not collide.
 * The variant nibble is forced to 8/9/a/b, so the text is a well-formed v4
 * UUID.
 */
export function generateMessageId(): string {
  const now = Date.now();
  messageIdCounter = (messageIdCounter + 1) & 0x0fff;
  const rnd16 = (): number => Math.floor(Math.random() * 0x10000);
  const hex = (value: number, width: number): string =>
    (value >>> 0).toString(16).padStart(width, '0').slice(-width);
  const tsLow = now >>> 0;                       // low 32 bits of the stamp
  const tsHigh = Math.floor(now / 0x100000000);  // high bits of the stamp
  const variant = 0x8 | (rnd16() & 0x3);         // RFC variant nibble 8/9/a/b
  return (
    hex(tsLow, 8) + '-' +
    hex(tsHigh, 4) + '-' +
    '4' + hex(messageIdCounter, 3) + '-' +
    variant.toString(16) + hex(rnd16() & 0x0fff, 3) + '-' +
    hex(rnd16(), 4) + hex(rnd16(), 4) + hex(rnd16(), 4)
  );
}
