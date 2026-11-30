import type { LiveTurnOutcome } from "./live-output-queues.service.ts";
import type { Transport } from "./socket-listener.port.ts";

/*
 * One connection's control frames, which go ahead of all live output (outbound-queue.service.ts): whole frames in
 * the order they came, and lazy hand-over frames made one at a time as the socket takes them. Each frame is written
 * where it stands, so a long hand-over never moves the frames queued behind it.
 */

const COMPACT_AFTER_CONTROL_FRAMES = 1024;

/** Lazy hand-over frames; `pending` is one made that the socket refused whole, written before the next is made. */
interface LazyEntry {
  readonly kind: "lazy";
  readonly frames: Iterator<Uint8Array, undefined>;
  pending: Uint8Array | undefined;
}

type ControlEntry = { readonly kind: "bytes"; readonly bytes: Uint8Array } | LazyEntry;

interface ControlState {
  entries: ControlEntry[];
  head: number;
  /** The bytes of whole frames queued or made and not yet written; a frame's unwritten rest is the caller's. */
  unsentBytes: number;
}

function _compact(state: ControlState): void {
  if (state.head >= COMPACT_AFTER_CONTROL_FRAMES && state.head * 2 >= state.entries.length) {
    state.entries = state.entries.slice(state.head);
    state.head = 0;
  }
}

/** Writes one frame: all of it, none of it (it waits), or part of it (the rest is handed back to write next). */
function _writeFrame(state: ControlState, transport: Transport, frame: Uint8Array): LiveTurnOutcome {
  const taken = transport.write(frame);
  if (taken === 0) {
    return { kind: "backpressured" };
  }
  state.unsentBytes -= frame.byteLength;
  if (taken < frame.byteLength) {
    return { kind: "partial", remaining: frame.subarray(taken) };
  }
  return { kind: "continued" };
}

function _pumpLazy(state: ControlState, transport: Transport, front: LazyEntry): LiveTurnOutcome {
  if (front.pending === undefined) {
    const next = front.frames.next();
    if (next.done === true) {
      state.head += 1;
      return { kind: "continued" };
    }
    front.pending = next.value;
    state.unsentBytes += next.value.byteLength;
  }
  const outcome = _writeFrame(state, transport, front.pending);
  if (outcome.kind !== "backpressured") {
    front.pending = undefined;
  }
  return outcome;
}

function _pumpFront(state: ControlState, transport: Transport): LiveTurnOutcome {
  const front = state.entries[state.head];
  if (front === undefined) {
    return { kind: "empty" };
  }
  if (front.kind === "lazy") {
    return _pumpLazy(state, transport, front);
  }
  const outcome = _writeFrame(state, transport, front.bytes);
  if (outcome.kind !== "backpressured") {
    state.head += 1;
    _compact(state);
  }
  return outcome;
}

export interface ControlFrames {
  push(frame: Uint8Array): void;
  pushLazily(frames: Iterator<Uint8Array, undefined>): void;
  /** Writes the frame at the front, or makes and writes the next frame of the lazy hand-over there. */
  pumpFront(transport: Transport): LiveTurnOutcome;
  hasPending(): boolean;
  unsentBytes(): number;
  clear(): void;
}

export function createControlFrames(): ControlFrames {
  const state: ControlState = { entries: [], head: 0, unsentBytes: 0 };
  return {
    push: (frame: Uint8Array): void => {
      state.entries.push({ kind: "bytes", bytes: frame });
      state.unsentBytes += frame.byteLength;
    },
    pushLazily: (frames: Iterator<Uint8Array, undefined>): void => {
      state.entries.push({ kind: "lazy", frames, pending: undefined });
    },
    pumpFront: (transport: Transport): LiveTurnOutcome => _pumpFront(state, transport),
    hasPending: (): boolean => state.head < state.entries.length,
    unsentBytes: (): number => state.unsentBytes,
    clear: (): void => {
      state.entries = [];
      state.head = 0;
      state.unsentBytes = 0;
    },
  };
}
