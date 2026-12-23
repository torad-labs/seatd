import type { PipeFramerTimer, PipeOutputFrameBody, PipeStreamV2Descriptor } from "./pipe-stream-v2.types.ts";
import { MAX_PIPE_V2_OUTPUT_BYTES } from "./pipe-stream-v2-fields.ts";

/**
 * Lossless per-descriptor line framer for Pipe Stream v2:
 * - Frames end at LF (0x0a) and keep LF. CR (0x0d) passes untouched.
 * - Lines exceeding `maxFrameBytes` split into `partial: true` pieces; the terminating piece ending in LF omits `partial`.
 * - Unfinished trailing bytes flush as `partial: true` after `quietFlushMs` of silence and on `flush()` (child exit).
 * - Valid UTF-8 whose JSON encoding fits within the payload budget is stored as `text`; arbitrary bytes use `base64`.
 * - Concatenating `decodeOutputFrameBytes(frame)` in order reproduces the exact raw bytes written.
 */

const LINE_FEED = 0x0a;
const DEFAULT_QUIET_FLUSH_MS = 150;
const MAX_JSON_TEXT_BYTES = 48_000;
const UTF8_CONTINUATION_MIN = 0x80;
const UTF8_CONTINUATION_MAX = 0xbf;
const MAX_UTF8_CHAR_BYTES = 4;

const BOM_BYTE_0 = 0xef;
const BOM_BYTE_1 = 0xbb;
const BOM_BYTE_2 = 0xbf;
const BOM_LENGTH = 3;

const utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true });
const utf8Encoder = new TextEncoder();

interface PipeLineFramerOptions {
  readonly descriptor: PipeStreamV2Descriptor;
  readonly timer: PipeFramerTimer;
  readonly maxFrameBytes?: number;
  readonly quietFlushMs?: number;
  onFrame(body: PipeOutputFrameBody): void;
}

function isUtf8Continuation(byte: number): boolean {
  return byte >= UTF8_CONTINUATION_MIN && byte <= UTF8_CONTINUATION_MAX;
}

/**
 * When splitting a buffer longer than `limit` bytes, avoid slicing in the middle of a multi-byte UTF-8 sequence
 * if a valid character boundary lies within the last 3 bytes, so valid UTF-8 stays `text` instead of falling back.
 */
function splitPointFor(bytes: Uint8Array, limit: number): number {
  if (bytes.byteLength <= limit || limit < MAX_UTF8_CHAR_BYTES) {
    return Math.min(bytes.byteLength, limit);
  }
  const nextByte = bytes[limit];
  if (nextByte === undefined || !isUtf8Continuation(nextByte)) {
    return limit;
  }
  for (let back = 1; back < MAX_UTF8_CHAR_BYTES; back += 1) {
    const candidate = limit - back;
    const lead = bytes[candidate];
    if (lead !== undefined && !isUtf8Continuation(lead)) {
      return candidate;
    }
  }
  return limit;
}

function decodeUtf8Lossless(bytes: Uint8Array): string {
  if (
    bytes.byteLength >= BOM_LENGTH &&
    bytes[0] === BOM_BYTE_0 &&
    bytes[1] === BOM_BYTE_1 &&
    bytes[2] === BOM_BYTE_2
  ) {
    return `\uFEFF${utf8StrictDecoder.decode(bytes.subarray(BOM_LENGTH))}`;
  }
  return utf8StrictDecoder.decode(bytes);
}

function encodeOutputBody(
  descriptor: PipeStreamV2Descriptor,
  bytes: Uint8Array,
  isPartial: boolean,
): PipeOutputFrameBody {
  let partialField: { readonly partial?: true } = {};
  if (isPartial) {
    partialField = { partial: true };
  }
  try {
    const text = decodeUtf8Lossless(bytes);
    if (utf8Encoder.encode(JSON.stringify(text)).byteLength <= MAX_JSON_TEXT_BYTES) {
      return { kind: "output", descriptor, text, ...partialField };
    }
  } catch (error: unknown) {
    if (!(error instanceof TypeError)) {
      throw error;
    }
  }
  return { kind: "output", descriptor, base64: bytes.toBase64(), ...partialField };
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.byteLength === 0) {
    return second;
  }
  if (second.byteLength === 0) {
    return first;
  }
  const combined = new Uint8Array(first.byteLength + second.byteLength);
  combined.set(first, 0);
  combined.set(second, first.byteLength);
  return combined;
}

/** One framer per `(child, descriptor)`. Drives quiet-period flushes solely through `PipeFramerTimer`. */
class PipeLineFramer {
  readonly #descriptor: PipeStreamV2Descriptor;
  readonly #timer: PipeFramerTimer;
  readonly #maxFrameBytes: number;
  readonly #quietFlushMs: number;
  readonly #onFrame: (body: PipeOutputFrameBody) => void;
  #pending: Uint8Array = new Uint8Array(0);
  #cancelQuiet: (() => void) | undefined;
  #isClosed: boolean;

  constructor(options: PipeLineFramerOptions) {
    this.#isClosed = false;
    const requestedMax = options.maxFrameBytes ?? MAX_PIPE_V2_OUTPUT_BYTES;
    if (!Number.isSafeInteger(requestedMax) || requestedMax < 1 || requestedMax > MAX_PIPE_V2_OUTPUT_BYTES) {
      throw new Error(`maxFrameBytes must be between 1 and ${MAX_PIPE_V2_OUTPUT_BYTES}`);
    }
    const requestedQuiet = options.quietFlushMs ?? DEFAULT_QUIET_FLUSH_MS;
    if (!Number.isSafeInteger(requestedQuiet) || requestedQuiet < 0) {
      throw new Error("quietFlushMs must be a non-negative integer");
    }
    this.#descriptor = options.descriptor;
    this.#timer = options.timer;
    this.#maxFrameBytes = requestedMax;
    this.#quietFlushMs = requestedQuiet;
    this.#onFrame = options.onFrame;
  }

  push(chunk: Uint8Array): void {
    if (this.#isClosed || chunk.byteLength === 0) {
      return;
    }
    this.#clearQuietTimer();
    this.#pending = concatBytes(this.#pending, chunk);
    this.#drainCompleteAndOversize();
    if (this.#pending.byteLength > 0) {
      this.#armQuietTimer();
    }
  }

  /** Emits any buffered unfinished trailing bytes as `partial: true`. Safe to call repeatedly. */
  flush(): void {
    this.#clearQuietTimer();
    while (this.#pending.byteLength > 0) {
      const cut = splitPointFor(this.#pending, this.#maxFrameBytes);
      const slice = this.#pending.slice(0, cut);
      this.#pending = this.#pending.slice(cut);
      this.#onFrame(encodeOutputBody(this.#descriptor, slice, true));
    }
  }

  /** Flushes any remaining trailing bytes on stream EOF / child exit and cancels timers. */
  close(): void {
    if (this.#isClosed) {
      return;
    }
    this.flush();
    this.#isClosed = true;
  }

  /** Cancels any pending quiet timer without emitting buffered bytes. */
  dispose(): void {
    this.#isClosed = true;
    this.#clearQuietTimer();
    this.#pending = new Uint8Array(0);
  }

  #drainCompleteAndOversize(): void {
    let offset = 0;
    while (offset < this.#pending.byteLength) {
      const newline = this.#pending.indexOf(LINE_FEED, offset);
      if (newline === -1) {
        const remaining = this.#pending.byteLength - offset;
        if (remaining < this.#maxFrameBytes) {
          break;
        }
        const window = this.#pending.subarray(offset);
        const cut = splitPointFor(window, this.#maxFrameBytes);
        this.#onFrame(encodeOutputBody(this.#descriptor, window.slice(0, cut), true));
        offset += cut;
      } else {
        const lineEnd = newline + 1;
        offset = this.#emitLine(offset, lineEnd);
      }
    }
    if (offset > 0) {
      this.#pending = this.#pending.slice(offset);
    }
  }

  #emitLine(start: number, lineEnd: number): number {
    let cursor = start;
    while (lineEnd - cursor > this.#maxFrameBytes) {
      const slice = this.#pending.subarray(cursor, lineEnd);
      const cut = splitPointFor(slice, this.#maxFrameBytes);
      this.#onFrame(encodeOutputBody(this.#descriptor, slice.slice(0, cut), true));
      cursor += cut;
    }
    this.#onFrame(encodeOutputBody(this.#descriptor, this.#pending.slice(cursor, lineEnd), false));
    return lineEnd;
  }

  #armQuietTimer(): void {
    this.#cancelQuiet = this.#timer.after(this.#quietFlushMs, () => {
      this.#cancelQuiet = undefined;
      if (!this.#isClosed) {
        this.flush();
      }
    });
  }

  #clearQuietTimer(): void {
    this.#cancelQuiet?.();
    this.#cancelQuiet = undefined;
  }
}

export type { PipeLineFramerOptions };
export { DEFAULT_QUIET_FLUSH_MS, PipeLineFramer };
