import type { EventLimits, ReplayRing, RingEntry } from "./event.types.ts";

/** A UTF-8 continuation byte is any byte from 0x80 to 0xBF. */
const UTF8_CONTINUATION_FIRST = 0x80;
const UTF8_CONTINUATION_LAST = 0xbf;

function evictOldest(replay: ReplayRing): void {
  const oldest = replay.ring.shift();
  if (oldest !== undefined) {
    replay.ringBytes -= oldest.bytes;
  }
}

function isUtf8Continuation(byte: number): boolean {
  return byte >= UTF8_CONTINUATION_FIRST && byte <= UTF8_CONTINUATION_LAST;
}

/**
 * Drops the first `drop` bytes of a chunk, then advances past any UTF-8 continuation byte so the
 * kept tail starts on a character boundary and stays decodable. Returns a fresh copy.
 */
function trimLeadingBytes(chunk: Uint8Array, drop: number): Uint8Array {
  let offset = drop;
  while (offset < chunk.length) {
    const next = chunk[offset];
    if (next === undefined || !isUtf8Continuation(next)) {
      break;
    }
    offset += 1;
  }
  return chunk.slice(offset);
}

/**
 * Cuts the ring's oldest entry down by `overflow` bytes: an output keeps its tail, cut on a UTF-8
 * boundary, and anything else, or an output cut to nothing, leaves the ring whole.
 */
function trimOrEvictOldest(replay: ReplayRing, oldest: RingEntry, overflow: number): void {
  if (oldest.event.kind !== "output" || oldest.bytes <= overflow) {
    evictOldest(replay);
    return;
  }
  const trimmed = trimLeadingBytes(oldest.event.bytes, overflow);
  if (trimmed.length === 0) {
    evictOldest(replay);
    return;
  }
  const dropped = oldest.bytes - trimmed.length;
  replay.ring[0] = {
    event: { kind: "output", seat: oldest.event.seat, bytes: trimmed },
    bytes: trimmed.length,
  };
  replay.ringBytes -= dropped;
}

/**
 * The replay ring. The byte budget is a hard bound: over-budget is resolved from the front by
 * trimming the oldest output's leading bytes to the remaining budget, keeping its tail
 * (`events/SeatEventBus.kt:120-136`). A cut lands on a UTF-8 boundary so the retained tail stays
 * decodable; a severed escape sequence is accepted, the same cut tmux makes at its cap. Even a
 * single oversized chunk is trimmed to its tail, so the budget bounds memory however large one
 * PTY read is. Zero-byte entries (hash, exit) are dropped whole when the loop reaches them.
 *
 * The entry holds the chunk the PTY delivered, without copying it. The terminal adapter therefore
 * owes every chunk its own buffer; a reused read buffer would rewrite retained history. A trimmed
 * tail is a fresh copy, so it never pins the evicted head's buffer.
 */
export function retain(
  limits: EventLimits,
  replay: ReplayRing,
  options: { readonly entry: RingEntry },
): void {
  const { entry } = options;
  replay.ring.push(entry);
  replay.ringBytes += entry.bytes;
  while (replay.ring.length > limits.replayEvents) {
    evictOldest(replay);
  }
  while (replay.ringBytes > limits.replayBytes && replay.ring.length > 0) {
    const [oldest] = replay.ring;
    if (oldest === undefined) {
      return;
    }
    trimOrEvictOldest(replay, oldest, replay.ringBytes - limits.replayBytes);
  }
}
