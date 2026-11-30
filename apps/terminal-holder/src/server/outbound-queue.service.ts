import { type ControlFrames, createControlFrames } from "./control-frames.service.ts";
import {
  createLiveOutputQueues,
  type LiveOutputQueues,
  type LiveTurnOutcome,
  type TerminalFloodNotice,
} from "./live-output-queues.service.ts";
import type { Transport } from "./socket-listener.port.ts";

/*
 * One connection's outbound frames: partial in-flight tail first, then high-priority control frames (and lazy
 * hand-over frames), then per-terminal bounded live PTY output drained in fair round-robin turns. Write errors,
 * `clear()`, and transport close always settle `whenEmpty()` waiters.
 */

interface QueueState {
  readonly transport: Transport;
  readonly onWriteError: ((error: unknown) => void) | undefined;
  readonly control: ControlFrames;
  readonly liveQueues: LiveOutputQueues;
  inFlight: Uint8Array | undefined;
  inFlightUnsentBytes: number;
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
  return state.inFlight === undefined && !state.control.hasPending() && !state.liveQueues.hasPending();
}

function _settleEmptyWaiters(state: QueueState): void {
  for (const settle of state.emptyWaiters.splice(0)) {
    settle();
  }
}

function _settleIfEmpty(state: QueueState): void {
  if (!_isEmpty(state)) {
    return;
  }
  state.control.clear();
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

/** Whether a turn's outcome stops the pump: the socket is full, or took part of a frame whose rest waits in flight. */
function _isStoppedBy(state: QueueState, outcome: LiveTurnOutcome): boolean {
  if (outcome.kind === "backpressured") {
    state.isBackpressured = true;
    return true;
  }
  if (outcome.kind === "partial") {
    _setInFlightTail(state, outcome.remaining);
    return true;
  }
  return false;
}

function _pump(state: QueueState): void {
  if (!_writeInFlight(state)) {
    return;
  }
  while (state.control.hasPending() && !_isInactive(state)) {
    if (_isStoppedBy(state, state.control.pumpFront(state.transport))) {
      return;
    }
  }
  while (state.liveQueues.hasPending() && !_isInactive(state)) {
    if (_isStoppedBy(state, state.liveQueues.pumpTurn(state.transport))) {
      return;
    }
  }
  _settleIfEmpty(state);
}

function _dropAll(state: QueueState): void {
  state.inFlight = undefined;
  state.inFlightUnsentBytes = 0;
  state.control.clear();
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
    state.control.push(frame);
    _pumpSafely(state);
  }
}

/**
 * A terminal that ended: its healthy unread tail moves, in order, to the control queue, so it is written before the
 * control frame queued next (its `exited`); a flooding terminal's, or one past `maxTailBytes`, is dropped.
 */
function _endTerminal(state: QueueState, terminalId: number, maxTailBytes: number): number {
  const tail = state.liveQueues.takeTail(terminalId, maxTailBytes);
  if (tail === undefined) {
    const dropped = state.liveQueues.dropTerminal(terminalId);
    _settleIfEmpty(state);
    return dropped;
  }
  for (const frame of tail) {
    state.control.push(frame);
  }
  _pumpSafely(state);
  return 0;
}

function _clear(state: QueueState): void {
  state.control.clear();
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
    control: createControlFrames(),
    liveQueues: createLiveOutputQueues({
      maxTerminalUnsentBytes: options.maxTerminalUnsentBytes,
      roundRobinQuantumBytes: options.roundRobinQuantumBytes,
      onTerminalFlood: options.onTerminalFlood,
    }),
    inFlight: undefined,
    inFlightUnsentBytes: 0,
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
  /** Ends a terminal's live output: a healthy tail of at most `maxTailBytes` is kept ahead of what follows. */
  endTerminal(terminalId: number, maxTailBytes: number): number;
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
        state.control.pushLazily(frames);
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
    endTerminal: (terminalId: number, maxTailBytes: number): number =>
      _endTerminal(state, terminalId, maxTailBytes),
    drained: (): void => {
      state.isBackpressured = false;
      _pumpSafely(state);
    },
    unsentBytes: (): number =>
      state.inFlightUnsentBytes + state.control.unsentBytes() + state.liveQueues.unsentBytes(),
    controlUnsentBytes: (): number => state.control.unsentBytes(),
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
