import {
  createLiveOutputQueues,
  type LiveOutputQueues,
  type TerminalFloodNotice,
} from "./live-output-queues.service.ts";
import type { Transport } from "./socket-listener.port.ts";

/*
 * One connection's outbound frames: partial in-flight tail first, then high-priority control frames (and lazy
 * hand-over frames), then per-terminal bounded live PTY output drained in fair round-robin turns. Write errors,
 * `clear()`, and transport close always settle `whenEmpty()` waiters.
 */

const COMPACT_AFTER_CONTROL_FRAMES = 1024;

type ControlEntry =
  | { readonly kind: "bytes"; readonly bytes: Uint8Array }
  | { readonly kind: "lazy"; readonly frames: Iterator<Uint8Array, undefined> };

interface QueueState {
  readonly transport: Transport;
  readonly onWriteError: ((error: unknown) => void) | undefined;
  readonly liveQueues: LiveOutputQueues;
  inFlight: Uint8Array | undefined;
  inFlightUnsentBytes: number;
  controlQueue: ControlEntry[];
  controlHead: number;
  controlUnsentBytes: number;
  isBackpressured: boolean;
  isFinishing: boolean;
  isBroken: boolean;
  isClosed: boolean;
  emptyWaiters: (() => void)[];
}

function _isInactive(state: QueueState): boolean {
  return state.isBroken || state.isClosed;
}

function _isEmpty(state: QueueState): boolean {
  return (
    state.inFlight === undefined &&
    state.controlHead >= state.controlQueue.length &&
    !state.liveQueues.hasPending()
  );
}

function _settleEmptyWaiters(state: QueueState): void {
  for (const settle of state.emptyWaiters.splice(0)) {
    settle();
  }
}

function _compactControl(state: QueueState): void {
  if (
    state.controlHead >= COMPACT_AFTER_CONTROL_FRAMES &&
    state.controlHead * 2 >= state.controlQueue.length
  ) {
    state.controlQueue = state.controlQueue.slice(state.controlHead);
    state.controlHead = 0;
  }
}

function _settleIfEmpty(state: QueueState): void {
  if (!_isEmpty(state)) {
    return;
  }
  state.controlQueue = [];
  state.controlHead = 0;
  state.isBackpressured = false;
  if (state.isFinishing && !_isInactive(state)) {
    state.isFinishing = false;
    try {
      state.transport.end();
    } catch (error: unknown) {
      state.isBroken = true;
      state.onWriteError?.(error);
    }
  }
  _settleEmptyWaiters(state);
}

function _setInFlightTail(state: QueueState, remaining: Uint8Array): void {
  state.inFlight = remaining;
  state.inFlightUnsentBytes = remaining.byteLength;
  state.isBackpressured = true;
}

function _writeInFlight(state: QueueState): boolean {
  if (state.inFlight === undefined) {
    return true;
  }
  const taken = state.transport.write(state.inFlight);
  if (taken < state.inFlight.byteLength) {
    _setInFlightTail(state, state.inFlight.subarray(taken));
    return false;
  }
  state.inFlight = undefined;
  state.inFlightUnsentBytes = 0;
  return true;
}

function _pumpControlFront(state: QueueState, front: ControlEntry): boolean {
  if (front.kind === "lazy") {
    const next = front.frames.next();
    if (next.done === true) {
      state.controlHead += 1;
    } else {
      state.controlUnsentBytes += next.value.byteLength;
      state.controlQueue.splice(state.controlHead, 0, { kind: "bytes", bytes: next.value });
    }
    return true;
  }
  const taken = state.transport.write(front.bytes);
  if (taken === front.bytes.byteLength) {
    state.controlHead += 1;
    state.controlUnsentBytes -= front.bytes.byteLength;
    return true;
  }
  if (taken === 0) {
    state.isBackpressured = true;
    return false;
  }
  state.controlHead += 1;
  state.controlUnsentBytes -= front.bytes.byteLength;
  _setInFlightTail(state, front.bytes.subarray(taken));
  return false;
}

function _pump(state: QueueState): void {
  if (!_writeInFlight(state)) {
    return;
  }
  while (state.controlHead < state.controlQueue.length && !_isInactive(state)) {
    const front = state.controlQueue[state.controlHead];
    if (front === undefined || !_pumpControlFront(state, front)) {
      _compactControl(state);
      return;
    }
  }
  _compactControl(state);
  while (state.liveQueues.hasPending() && !_isInactive(state)) {
    const outcome = state.liveQueues.pumpTurn(state.transport);
    if (outcome.kind === "backpressured") {
      state.isBackpressured = true;
      return;
    }
    if (outcome.kind === "partial") {
      _setInFlightTail(state, outcome.remaining);
      return;
    }
  }
  _settleIfEmpty(state);
}

function _dropAll(state: QueueState): void {
  state.inFlight = undefined;
  state.inFlightUnsentBytes = 0;
  state.controlQueue = [];
  state.controlHead = 0;
  state.controlUnsentBytes = 0;
  state.liveQueues.clear();
  state.isBackpressured = false;
  state.isFinishing = false;
}

function _pumpSafely(state: QueueState): void {
  if (_isInactive(state) || state.isBackpressured) {
    return;
  }
  try {
    _pump(state);
  } catch (error: unknown) {
    state.isBroken = true;
    _dropAll(state);
    _settleEmptyWaiters(state);
    state.onWriteError?.(error);
    try {
      state.transport.destroy();
    } catch (destroyError: unknown) {
      state.onWriteError?.(destroyError);
    }
  }
}

function _send(state: QueueState, frame: Uint8Array): void {
  if (!_isInactive(state)) {
    state.controlQueue.push({ kind: "bytes", bytes: frame });
    state.controlUnsentBytes += frame.byteLength;
    _pumpSafely(state);
  }
}

function _clear(state: QueueState): void {
  state.controlQueue = [];
  state.controlHead = 0;
  state.controlUnsentBytes = 0;
  state.liveQueues.clear();
  state.isBackpressured = false;
  _settleEmptyWaiters(state);
  _settleIfEmpty(state);
}

function _whenEmpty(state: QueueState): Promise<void> {
  if (_isInactive(state) || _isEmpty(state)) {
    return Promise.resolve();
  }
  return new Promise<void>((settle: () => void): void => {
    state.emptyWaiters.push(settle);
  });
}

function _initialState(transport: Transport, options: OutboundQueueOptions): QueueState {
  return {
    transport,
    onWriteError: options.onWriteError,
    liveQueues: createLiveOutputQueues({
      maxTerminalUnsentBytes: options.maxTerminalUnsentBytes,
      roundRobinQuantumBytes: options.roundRobinQuantumBytes,
      onTerminalFlood: options.onTerminalFlood,
    }),
    inFlight: undefined,
    inFlightUnsentBytes: 0,
    controlQueue: [],
    controlHead: 0,
    controlUnsentBytes: 0,
    isBackpressured: false,
    isFinishing: false,
    isBroken: false,
    isClosed: false,
    emptyWaiters: [],
  };
}

export type { TerminalFloodNotice } from "./live-output-queues.service.ts";

export interface OutboundQueueOptions {
  readonly maxTerminalUnsentBytes?: number | undefined;
  readonly roundRobinQuantumBytes?: number | undefined;
  readonly onWriteError?: ((error: unknown) => void) | undefined;
  readonly onTerminalFlood?: ((notice: TerminalFloodNotice) => void) | undefined;
}

export interface OutboundQueue {
  send(frame: Uint8Array): void;
  sendLazily(frames: Iterator<Uint8Array, undefined>): void;
  sendLive(terminalId: number, frame: Uint8Array): void;
  dropTerminal(terminalId: number): number;
  drained(): void;
  unsentBytes(): number;
  controlUnsentBytes(): number;
  terminalUnsentBytes(terminalId: number): number;
  activeLiveTerminalCount(): number;
  clear(): void;
  closed(): void;
  finish(): void;
  whenEmpty(): Promise<void>;
}

export function createOutboundQueue(transport: Transport, options: OutboundQueueOptions = {}): OutboundQueue {
  const state = _initialState(transport, options);
  return {
    send: (frame: Uint8Array): void => _send(state, frame),
    sendLazily: (frames: Iterator<Uint8Array, undefined>): void => {
      if (!_isInactive(state)) {
        state.controlQueue.push({ kind: "lazy", frames });
        _pumpSafely(state);
      }
    },
    sendLive: (terminalId: number, frame: Uint8Array): void => {
      if (!_isInactive(state)) {
        state.liveQueues.enqueue(terminalId, frame);
        _pumpSafely(state);
      }
    },
    dropTerminal: (terminalId: number): number => {
      const dropped = state.liveQueues.dropTerminal(terminalId);
      _settleIfEmpty(state);
      return dropped;
    },
    drained: (): void => {
      state.isBackpressured = false;
      _pumpSafely(state);
    },
    unsentBytes: (): number =>
      state.inFlightUnsentBytes + state.controlUnsentBytes + state.liveQueues.unsentBytes(),
    controlUnsentBytes: (): number => state.controlUnsentBytes,
    terminalUnsentBytes: (terminalId: number): number => state.liveQueues.terminalUnsentBytes(terminalId),
    activeLiveTerminalCount: (): number => state.liveQueues.activeTerminalCount(),
    clear: (): void => _clear(state),
    closed: (): void => {
      state.isClosed = true;
      _dropAll(state);
      _settleEmptyWaiters(state);
    },
    finish: (): void => {
      state.isFinishing = true;
      _settleIfEmpty(state);
    },
    whenEmpty: (): Promise<void> => _whenEmpty(state),
  };
}
