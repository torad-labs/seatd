import type { Transport } from "./socket-listener.port.ts";

/*
 * What waits to be written on one connection, in the order it was queued. Frames queued whole count as unsent
 * from the moment they are queued. Frames queued lazily, as a hand-over's are, are encoded one at a time, only
 * when everything before them has been written, so a hand-over of every held replay never sits encoded in memory
 * and never counts toward the slow-reader cap until the socket is ready for it.
 */

/** Written frames leave the front of the queue; it is compacted once this many have, and they are half of it. */
const COMPACT_AFTER_ITEMS = 1024;

/** Encoded bytes. `isStarted` once the socket took part of them: the rest must follow, or the stream breaks. */
interface QueuedBytes {
  readonly kind: "bytes";
  bytes: Uint8Array;
  isStarted: boolean;
}

type QueueItem = QueuedBytes | { readonly kind: "lazy"; readonly frames: Iterator<Uint8Array, undefined> };

interface QueueState {
  readonly transport: Transport;
  readonly onWriteError: ((error: unknown) => void) | undefined;
  queued: QueueItem[];
  head: number;
  unsentBytes: number;
  isFinishing: boolean;
  isBroken: boolean;
  emptyWaiters: (() => void)[];
}

function _compact(state: QueueState): void {
  if (state.head >= COMPACT_AFTER_ITEMS && state.head * 2 >= state.queued.length) {
    state.queued = state.queued.slice(state.head);
    state.head = 0;
  }
}

function _settleIfEmpty(state: QueueState): void {
  if (state.head < state.queued.length) {
    return;
  }
  state.queued = [];
  state.head = 0;
  if (state.isFinishing) {
    state.isFinishing = false;
    state.transport.end();
  }
  for (const settle of state.emptyWaiters.splice(0)) {
    settle();
  }
}

/** Writes the front bytes. True when the socket took them all. */
function _writeBytes(state: QueueState, front: QueuedBytes): boolean {
  const taken = state.transport.write(front.bytes);
  state.unsentBytes -= taken;
  if (taken < front.bytes.byteLength) {
    front.bytes = front.bytes.subarray(taken);
    front.isStarted ||= taken > 0;
    return false;
  }
  state.head += 1;
  return true;
}

/** Writes or encodes the front item. True when the next item may be written too. */
function _pumpFront(state: QueueState, front: QueueItem): boolean {
  if (front.kind === "bytes") {
    return _writeBytes(state, front);
  }
  const next = front.frames.next();
  if (next.done === true) {
    state.head += 1;
  } else {
    // The frame takes the place before its source, so what follows it waits behind both.
    state.unsentBytes += next.value.byteLength;
    state.queued.splice(state.head, 0, { kind: "bytes", bytes: next.value, isStarted: false });
  }
  return true;
}

/** Writes from the front until the socket takes no more or nothing is left. */
function _pump(state: QueueState): void {
  let front = state.queued[state.head];
  while (front !== undefined && !state.isBroken && _pumpFront(state, front)) {
    front = state.queued[state.head];
  }
  _compact(state);
  _settleIfEmpty(state);
}

function _pumpSafely(state: QueueState): void {
  try {
    _pump(state);
  } catch (error: unknown) {
    // The socket is gone. Its close reaches the server through the listener, and nothing more is written.
    state.isBroken = true;
    state.queued = [];
    state.head = 0;
    state.unsentBytes = 0;
    state.onWriteError?.(error);
    state.transport.destroy();
  }
}

/** Drops what waits, but the rest of a frame the socket has begun, so a frame sent after still reads whole. */
function _clear(state: QueueState): void {
  const front = state.queued[state.head];
  state.queued = [];
  state.head = 0;
  state.unsentBytes = 0;
  if (front?.kind === "bytes" && front.isStarted) {
    state.queued.push(front);
    state.unsentBytes = front.bytes.byteLength;
  }
  _settleIfEmpty(state);
}

/** One connection's outbound frames. */
export interface OutboundQueue {
  /** Queues an encoded frame after everything queued, and writes what the socket takes. */
  send(frame: Uint8Array): void;
  /** Queues frames to encode only when the socket is ready for each, after everything queued. */
  sendLazily(frames: Iterator<Uint8Array, undefined>): void;
  /** The socket takes bytes again. */
  drained(): void;
  /** Encoded bytes still waiting for the socket. */
  unsentBytes(): number;
  /** Drops everything still waiting, but the rest of a frame the socket has begun. */
  clear(): void;
  /** Ends the socket once everything queued is written. */
  finish(): void;
  /** Settles once nothing waits. */
  whenEmpty(): Promise<void>;
}

export function createOutboundQueue(
  transport: Transport,
  onWriteError?: (error: unknown) => void,
): OutboundQueue {
  const state: QueueState = {
    transport,
    onWriteError,
    queued: [],
    head: 0,
    unsentBytes: 0,
    isFinishing: false,
    isBroken: false,
    emptyWaiters: [],
  };
  return {
    send: (frame: Uint8Array): void => {
      if (state.isBroken) {
        return;
      }
      state.queued.push({ kind: "bytes", bytes: frame, isStarted: false });
      state.unsentBytes += frame.byteLength;
      _pumpSafely(state);
    },
    sendLazily: (frames: Iterator<Uint8Array, undefined>): void => {
      if (state.isBroken) {
        return;
      }
      state.queued.push({ kind: "lazy", frames });
      _pumpSafely(state);
    },
    drained: (): void => _pumpSafely(state),
    unsentBytes: (): number => state.unsentBytes,
    clear: (): void => _clear(state),
    finish: (): void => {
      state.isFinishing = true;
      _settleIfEmpty(state);
    },
    whenEmpty: (): Promise<void> =>
      new Promise<void>((settle: () => void): void => {
        state.emptyWaiters.push(settle);
        _settleIfEmpty(state);
      }),
  };
}
