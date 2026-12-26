import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  CONTROL_TAG,
  FRAME_KIND_BYTES,
  FRAME_LENGTH_BYTES,
  MAX_HOLDER_FRAME_BYTES,
} from "./holder-protocol.ts";

/*
 * The holder protocol's framing (holder-protocol.ts): a 4-byte big-endian length of what follows, a 1-byte kind,
 * and the payload. This file knows nothing of what a payload means.
 */

const EMPTY_BYTES = new Uint8Array(0);

/** The most a frame's length prefix may say: the whole frame is at most 4 MiB, the prefix included. */
const MAX_FRAME_LENGTH: number = MAX_HOLDER_FRAME_BYTES - FRAME_LENGTH_BYTES;

/** The failure a length prefix calls for, or undefined when the frame it announces may be read. */
function failureOfLength(length: number): FrameFailure | undefined {
  if (length === 0) {
    return { kind: "empty" };
  }
  if (length > MAX_FRAME_LENGTH) {
    return {
      kind: "oversized",
      byteLength: FRAME_LENGTH_BYTES + length,
      maxByteLength: MAX_HOLDER_FRAME_BYTES,
    };
  }
  return undefined;
}

/** The state one decoder carries between pushes. */
interface DecoderState {
  /** Bytes of an unfinished frame, in `carried[0 .. carriedLength)`. */
  carried: Uint8Array;
  carriedLength: number;
  failure: FrameFailure | undefined;
}

/** The carried bytes followed by the chunk, as one view. The carry buffer grows to fit. */
function joinCarried(state: DecoderState, chunk: Uint8Array): Uint8Array {
  if (state.carriedLength === 0) {
    return chunk;
  }
  const needed = state.carriedLength + chunk.byteLength;
  if (needed > state.carried.byteLength) {
    const grown = new Uint8Array(Math.max(needed, state.carried.byteLength * 2));
    grown.set(state.carried.subarray(0, state.carriedLength));
    state.carried = grown;
  }
  state.carried.set(chunk, state.carriedLength);
  state.carriedLength = needed;
  return state.carried.subarray(0, needed);
}

/** Keeps what the walk did not consume, at the front of the carry buffer. */
function carryRemainder(state: DecoderState, view: Uint8Array, consumed: number): void {
  const remaining = view.byteLength - consumed;
  if (remaining === 0) {
    state.carriedLength = 0;
    return;
  }
  const tail = view.subarray(consumed);
  if (remaining > state.carried.byteLength) {
    const grown = new Uint8Array(remaining);
    grown.set(tail);
    state.carried = grown;
  } else {
    // A typed array's set reads its source before writing when the two overlap.
    state.carried.set(tail);
  }
  state.carriedLength = remaining;
}

function pushChunk(state: DecoderState, chunk: Uint8Array): FramePush {
  if (state.failure !== undefined) {
    return { frames: [], failure: state.failure };
  }
  const view = joinCarried(state, chunk);
  const header = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const frames: RawFrame[] = [];
  let offset = 0;
  while (view.byteLength - offset >= FRAME_LENGTH_BYTES) {
    const length = header.getUint32(offset, false);
    const failure = failureOfLength(length);
    if (failure !== undefined) {
      state.failure = failure;
      state.carriedLength = 0;
      return { frames, failure };
    }
    const bodyStart = offset + FRAME_LENGTH_BYTES;
    if (view.byteLength - bodyStart < length) {
      break;
    }
    // A copy, so a frame never changes under its reader when the carry buffer is reused.
    const payload = view.slice(bodyStart + FRAME_KIND_BYTES, bodyStart + length);
    frames.push({ kind: header.getUint8(bodyStart), payload });
    offset = bodyStart + length;
  }
  carryRemainder(state, view, offset);
  return { frames, failure: undefined };
}

/** One frame off the stream: its kind byte and its payload. The payload is the frame's own copy. */
export interface RawFrame {
  readonly kind: number;
  readonly payload: Uint8Array;
}

/** Why a frame could not be read or written. After one, the stream's frame boundaries are lost. */
export type FrameFailure =
  /** A frame longer than 4 MiB, by its length prefix or by what an encoder was handed. */
  | { readonly kind: "oversized"; readonly byteLength: number; readonly maxByteLength: number }
  /** A length prefix of zero: a frame with no kind byte. */
  | { readonly kind: "empty" }
  /** The stream ended inside a frame. */
  | { readonly kind: "truncated"; readonly heldBytes: number };

/** What one `push` produced: the whole frames, in order, and the failure that stopped it, if one did. */
export interface FramePush {
  readonly frames: readonly RawFrame[];
  /** Once set, every later push answers it again and reads nothing: the caller closes the connection. */
  readonly failure: FrameFailure | undefined;
}

/** One stream's frames, from the chunks a socket delivers. One decoder per connection. */
export interface HolderFrameDecoder {
  /** Takes a chunk as it came: a frame may be split across chunks, and one chunk may hold many frames. */
  push(chunk: Uint8Array): FramePush;
  /** The stream ended: a frame still unfinished is `truncated`. */
  finish(): Result<void, FrameFailure>;
}

/** What `encodeRawFrame` refuses: a frame that would pass 4 MiB. */
export interface FrameTooLarge {
  readonly kind: "oversized";
  readonly byteLength: number;
  readonly maxByteLength: number;
}

/** Writes one frame: the length of the kind and payload, the kind byte, the payload. */
export function encodeRawFrame(frame: RawFrame): Result<Uint8Array, FrameTooLarge> {
  const frameBytes = FRAME_LENGTH_BYTES + FRAME_KIND_BYTES + frame.payload.byteLength;
  if (frameBytes > MAX_HOLDER_FRAME_BYTES) {
    return err({ kind: "oversized", byteLength: frameBytes, maxByteLength: MAX_HOLDER_FRAME_BYTES });
  }
  const bytes = new Uint8Array(frameBytes);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, FRAME_KIND_BYTES + frame.payload.byteLength, false);
  view.setUint8(FRAME_LENGTH_BYTES, frame.kind);
  bytes.set(frame.payload, FRAME_LENGTH_BYTES + FRAME_KIND_BYTES);
  return ok(bytes);
}

/**
 * A streaming decoder: it takes chunks as a socket delivers them and returns each whole frame once, in order. A
 * length prefix of zero, or one that announces a frame past 4 MiB, ends the stream's framing: the push returns
 * the frames before it with the failure, and every later push answers the same failure.
 */
export function createHolderFrameDecoder(): HolderFrameDecoder {
  const state: DecoderState = { carried: EMPTY_BYTES, carriedLength: 0, failure: undefined };
  return {
    push: (chunk: Uint8Array): FramePush => pushChunk(state, chunk),
    finish: (): Result<void, FrameFailure> => {
      if (state.failure !== undefined) {
        return err(state.failure);
      }
      if (state.carriedLength > 0) {
        return err({ kind: "truncated", heldBytes: state.carriedLength });
      }
      return ok(undefined);
    },
  };
}

/** The proof frame is separate so that an operation may still use the entire frame budget. */
export function controllerProof(tag: Uint8Array): Uint8Array {
  const frame = encodeRawFrame({ kind: CONTROL_TAG, payload: tag });
  if (!frame.ok) {
    throw new Error("oversized controller proof");
  }
  return frame.value;
}

export function authenticatedFrame(frame: Uint8Array, tag: Uint8Array): Uint8Array {
  const proof = controllerProof(tag);
  const joined = new Uint8Array(proof.length + frame.length);
  joined.set(proof);
  joined.set(frame, proof.length);
  return joined;
}
