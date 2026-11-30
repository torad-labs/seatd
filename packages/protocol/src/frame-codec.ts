import type { JsonValue } from "./json-value.types.ts";
import { FRAME_HEADER_BYTES, MAX_FRAME_BYTES } from "./limits.ts";
import { err, ok, type Result } from "./protocol-result.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const EMPTY_BYTES = new Uint8Array(0);
// The UTF-8 encoding of U+FEFF.
const BYTE_ORDER_MARK_FIRST_BYTE = 0xef;
const BYTE_ORDER_MARK_SECOND_BYTE = 0xbb;
const BYTE_ORDER_MARK_THIRD_BYTE = 0xbf;

const MALFORMED_FRAME: DecodedFrame = Object.freeze({ kind: "malformed" });

/** A length of zero is as invalid as an oversized one (`server/Framing.kt:80`). */
function isRejectableFrameLength(byteLength: number): boolean {
  return byteLength > MAX_FRAME_BYTES || byteLength <= 0;
}

/** The UTF-8 encoding of U+FEFF, which `JSON.parse` does not accept as whitespace. */
function startsWithByteOrderMark(body: Uint8Array): boolean {
  return (
    body[0] === BYTE_ORDER_MARK_FIRST_BYTE &&
    body[1] === BYTE_ORDER_MARK_SECOND_BYTE &&
    body[2] === BYTE_ORDER_MARK_THIRD_BYTE
  );
}

/**
 * Parses one frame body. Unparseable JSON is malformed, and so is a body that parses to `null`:
 * the legacy cannot tell the two apart, because both become a `null` frame
 * (`server/Framing.kt:200-205`), and it answers both with `MALFORMED`. A body that starts with a
 * byte order mark is malformed too. The legacy's `toString("utf8")` keeps the mark, so its
 * `JSON.parse` throws, while a default `TextDecoder` strips the mark and would run the verb.
 */
function decodeBody(body: Uint8Array): DecodedFrame {
  if (startsWithByteOrderMark(body)) {
    return MALFORMED_FRAME;
  }
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(textDecoder.decode(body));
  } catch (error) {
    if (error instanceof SyntaxError) {
      return MALFORMED_FRAME;
    }
    throw error;
  }
  if (parsed === null) {
    return MALFORMED_FRAME;
  }
  // JSON.parse yields exactly the JSON value space, which is what JsonValue names.
  return { kind: "payload", payload: parsed };
}

/**
 * One frame off the wire: either its parsed payload, or the marker for a frame the decoder
 * refused. The legacy expresses the second case as a `null` entry in its frame list
 * (`server/Framing.kt:160,200-205`) and the socket layer answers it with `MALFORMED`.
 */
type DecodedFrame =
  | { readonly kind: "payload"; readonly payload: JsonValue }
  | { readonly kind: "malformed" };

/** What one `push` produced. */
interface DecodeOutcome {
  readonly frames: readonly DecodedFrame[];
  /**
   * True when this push stopped early at its frame cap with bytes still unread, which means the
   * peer over-packed one chunk. The remainder was dropped and frame-boundary sync abandoned, so
   * the caller destroys the connection (`server/Framing.kt:98-102,118-121`).
   */
  readonly hasHitFrameCap: boolean;
}

/** Why the encoder refused: the body would not fit a protocol 1 frame. */
interface FrameTooLargeFailure {
  readonly kind: "frameTooLarge";
  readonly byteLength: number;
  readonly maxByteLength: number;
}

interface FrameDecoderOptions {
  /**
   * Frames one `push` may decode before it stops. Unbounded by default, as in the legacy, so an
   * attach client reading a long burst in one chunk keeps every frame
   * (`server/Framing.kt:83-89`). The daemon passes `MAX_FRAMES_PER_CHUNK`.
   */
  readonly maxFramesPerPush?: number;
}

/** Writes a payload as a 4-byte big-endian length followed by its UTF-8 JSON body. */
function encodeFrame(payload: JsonValue): Result<Uint8Array, FrameTooLargeFailure> {
  const body = textEncoder.encode(JSON.stringify(payload));
  // Never emit a frame our own decoder would reject: it would desync or drop the connection on
  // our own traffic (`server/Framing.kt:59-63`).
  if (body.byteLength > MAX_FRAME_BYTES) {
    return err({ kind: "frameTooLarge", byteLength: body.byteLength, maxByteLength: MAX_FRAME_BYTES });
  }
  const frame = new Uint8Array(FRAME_HEADER_BYTES + body.byteLength);
  new DataView(frame.buffer).setUint32(0, body.byteLength, false);
  frame.set(body, FRAME_HEADER_BYTES);
  return ok(frame);
}

/**
 * Takes chunks and returns whole frames. One decoder per connection: it carries the tail of a
 * frame split across chunks. A chunk with nothing carried is walked in place, never copied, and
 * every frame it hands back is already parsed, so nothing it returns points into its buffer.
 */
class FrameDecoder {
  readonly #maxFramesPerPush: number;
  /** Bytes carried over from earlier pushes, held in `#carried[0 .. #carriedLength)`. */
  #carried: Uint8Array = EMPTY_BYTES;
  #carriedLength = 0;

  constructor(options: FrameDecoderOptions = {}) {
    this.#maxFramesPerPush = options.maxFramesPerPush ?? Number.POSITIVE_INFINITY;
  }

  /** Bytes held for an unfinished frame. The daemon charges these against its inbound budget. */
  get bufferedByteLength(): number {
    return this.#carriedLength;
  }

  push(chunk: Uint8Array): DecodeOutcome {
    // With nothing carried, walk the chunk itself, so a chunk of whole frames is never copied.
    let view = chunk;
    if (this.#carriedLength !== 0) {
      view = this.#joinCarried(chunk);
    }
    const frames: DecodedFrame[] = [];
    let offset = 0;
    const header = new DataView(view.buffer, view.byteOffset, view.byteLength);

    while (offset < view.byteLength) {
      // Stop before decoding past the cap. The loop guard already proved bytes remain, so
      // reaching the cap here means the peer over-packed this chunk. Drop what is left: the
      // caller destroys the connection, and frame-boundary sync goes with it
      // (`server/Framing.kt:98-102,113-121`).
      if (frames.length >= this.#maxFramesPerPush) {
        this.#carriedLength = 0;
        return { frames, hasHitFrameCap: true };
      }
      const available = view.byteLength - offset;
      if (available < FRAME_HEADER_BYTES) {
        break;
      }
      const bodyLength = header.getUint32(offset, false);
      if (isRejectableFrameLength(bodyLength)) {
        // Once a claimed length is rejected, frame-boundary sync can no longer be trusted: the
        // bytes that length promised were never consumed. Drop everything and stop, so a chunk of
        // packed zero prefixes yields one malformed frame instead of one per four bytes
        // (`server/Framing.kt:73-79,157-162`).
        frames.push(MALFORMED_FRAME);
        this.#carriedLength = 0;
        return { frames, hasHitFrameCap: false };
      }
      if (available - FRAME_HEADER_BYTES < bodyLength) {
        break;
      }
      const bodyStart = offset + FRAME_HEADER_BYTES;
      frames.push(decodeBody(view.subarray(bodyStart, bodyStart + bodyLength)));
      offset = bodyStart + bodyLength;
    }

    this.#carryRemainder(view, offset);
    return { frames, hasHitFrameCap: false };
  }

  /** Appends a chunk to the carried bytes and returns the whole run as one view. */
  #joinCarried(chunk: Uint8Array): Uint8Array {
    const needed = this.#carriedLength + chunk.byteLength;
    if (needed > this.#carried.byteLength) {
      const grown = new Uint8Array(Math.max(needed, this.#carried.byteLength * 2));
      grown.set(this.#carried.subarray(0, this.#carriedLength));
      this.#carried = grown;
    }
    this.#carried.set(chunk, this.#carriedLength);
    this.#carriedLength = needed;
    return this.#carried.subarray(0, needed);
  }

  /**
   * Keeps whatever the walk did not consume, moved to the front of the buffer. `view` is either
   * the caller's chunk or a prefix of this buffer; a typed-array `set` copies correctly in both
   * cases, because it is specified to read the source before writing when the buffers overlap.
   */
  #carryRemainder(view: Uint8Array, consumedBytes: number): void {
    const remaining = view.byteLength - consumedBytes;
    if (remaining === 0) {
      this.#carriedLength = 0;
      return;
    }
    const tail = view.subarray(consumedBytes, view.byteLength);
    if (remaining > this.#carried.byteLength) {
      const grown = new Uint8Array(remaining);
      grown.set(tail);
      this.#carried = grown;
    } else {
      this.#carried.set(tail);
    }
    this.#carriedLength = remaining;
  }
}

export type { DecodedFrame, FrameTooLargeFailure };
export { encodeFrame, FrameDecoder };
