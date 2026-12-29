import { compactFront } from "#kernel/front-list.ts";
import type { Transport } from "./socket-listener.port.ts";

/*
 * Per-terminal bounded live PTY output queues with O(1) fair round-robin scheduling and throttled per-episode
 * flood notices. A flooding terminal drops only its own oldest unread frames so its newest output catches up
 * cleanly without blocking healthy terminals or dropping the shared controller connection.
 */

const COMPACT_AFTER_TERMINAL_FRAMES = 128;

interface TerminalQueue {
  entries: Uint8Array[];
  head: number;
  unsentBytes: number;
  /** The terminal's exit frame, which no later output evicts. */
  exit: Uint8Array | undefined;
}

interface LiveQueuesState {
  readonly maxTerminalUnsentBytes: number;
  readonly roundRobinQuantumBytes: number;
  readonly onTerminalFlood: ((notice: TerminalFloodNotice) => void) | undefined;
  /**
   * The terminals with unsent output, in the order their turns come. An insertion-ordered Map gives O(1) front lookup,
   * O(1) mid-ring deletion, and O(1) back rotation.
   */
  readonly queues: Map<number, TerminalQueue>;
  /** The terminals whose loss was told, each until its queue empties. */
  readonly floodedTerminals: Set<number>;
}

function _evictOldestToFit(state: LiveQueuesState, queue: TerminalQueue, neededBytes: number): number {
  let evictedBytes = 0;
  let passedExit: Uint8Array | undefined;
  while (
    queue.head < queue.entries.length &&
    queue.unsentBytes + neededBytes > state.maxTerminalUnsentBytes
  ) {
    const oldest = queue.entries[queue.head];
    queue.head += 1;
    if (oldest !== undefined && oldest === queue.exit) {
      passedExit = oldest;
    } else if (oldest !== undefined) {
      queue.unsentBytes -= oldest.byteLength;
      evictedBytes += oldest.byteLength;
    }
  }
  if (passedExit !== undefined) {
    // Everything before the exit is gone, so it leads what is left.
    queue.head -= 1;
    queue.entries[queue.head] = passedExit;
  }
  compactFront(queue, COMPACT_AFTER_TERMINAL_FRAMES);
  return evictedBytes;
}

function _recordFlood(state: LiveQueuesState, terminalId: number, evictedBytes: number): void {
  if (!state.floodedTerminals.has(terminalId)) {
    state.floodedTerminals.add(terminalId);
    state.onTerminalFlood?.({ terminalId, droppedBytes: evictedBytes });
  }
}

function _enqueue(state: LiveQueuesState, terminalId: number, frame: Uint8Array): void {
  let queue = state.queues.get(terminalId);
  if (queue === undefined) {
    queue = { entries: [], head: 0, unsentBytes: 0, exit: undefined };
    state.queues.set(terminalId, queue);
  }
  const evictedBytes = _evictOldestToFit(state, queue, frame.byteLength);
  queue.entries.push(frame);
  queue.unsentBytes += frame.byteLength;
  if (evictedBytes > 0) {
    _recordFlood(state, terminalId, evictedBytes);
  }
}

function _finishTurn(state: LiveQueuesState, terminalId: number, shouldRotate: boolean): void {
  const queue = state.queues.get(terminalId);
  if (queue === undefined || queue.head >= queue.entries.length) {
    state.queues.delete(terminalId);
    state.floodedTerminals.delete(terminalId);
    return;
  }
  compactFront(queue, COMPACT_AFTER_TERMINAL_FRAMES);
  if (shouldRotate) {
    state.queues.delete(terminalId);
    state.queues.set(terminalId, queue);
  }
}

function _consumeFront(queue: TerminalQueue, frame: Uint8Array): void {
  queue.head += 1;
  queue.unsentBytes -= frame.byteLength;
}

function _pumpOneTurn(state: LiveQueuesState, transport: Transport): LiveTurnOutcome {
  const front = state.queues.entries().next().value;
  if (front === undefined) {
    return { kind: "empty" };
  }
  const [terminalId, queue] = front;
  let writtenThisTurn = 0;
  while (writtenThisTurn < state.roundRobinQuantumBytes) {
    const frame = queue.entries[queue.head];
    if (frame === undefined) {
      _finishTurn(state, terminalId, false);
      return { kind: "continued" };
    }
    const taken = transport.write(frame);
    if (taken === frame.byteLength) {
      _consumeFront(queue, frame);
      writtenThisTurn += taken;
    } else if (taken === 0) {
      _finishTurn(state, terminalId, writtenThisTurn > 0);
      return { kind: "backpressured" };
    } else {
      _consumeFront(queue, frame);
      _finishTurn(state, terminalId, true);
      return { kind: "partial", remaining: frame.subarray(taken) };
    }
  }
  _finishTurn(state, terminalId, true);
  return { kind: "continued" };
}

function _dropTerminal(state: LiveQueuesState, terminalId: number): number {
  const droppedBytes = state.queues.get(terminalId)?.unsentBytes ?? 0;
  state.queues.delete(terminalId);
  state.floodedTerminals.delete(terminalId);
  return droppedBytes;
}

/** Keep a healthy tail in the fair ring. One final exit frame may follow it without evicting any data. */
function _appendExit(state: LiveQueuesState, id: number, frame: Uint8Array): boolean {
  const queue = state.queues.get(id);
  if (queue === undefined || state.floodedTerminals.has(id)) {
    return false;
  }
  queue.entries.push(frame);
  queue.exit = frame;
  queue.unsentBytes += frame.byteLength;
  return true;
}

/** Default unread live output cap per terminal: 2 MiB. */
export const DEFAULT_MAX_TERMINAL_UNSENT_BYTES = 2_097_152;
/** Default live bytes drained from one terminal per round-robin turn: 64 KiB. */
export const DEFAULT_ROUND_ROBIN_QUANTUM_BYTES = 65_536;

export interface TerminalFloodNotice {
  readonly terminalId: number;
  readonly droppedBytes: number;
}

export type LiveTurnOutcome =
  | { readonly kind: "empty" }
  | { readonly kind: "continued" }
  | { readonly kind: "backpressured" }
  | { readonly kind: "partial"; readonly remaining: Uint8Array };

export interface LiveOutputQueuesOptions {
  readonly maxTerminalUnsentBytes?: number | undefined;
  readonly roundRobinQuantumBytes?: number | undefined;
  readonly onTerminalFlood?: ((notice: TerminalFloodNotice) => void) | undefined;
}

export interface LiveOutputQueues {
  enqueue(terminalId: number, frame: Uint8Array): void;
  pumpTurn(transport: Transport): LiveTurnOutcome;
  dropTerminal(terminalId: number): number;
  appendExit(id: number, frame: Uint8Array): boolean;
  clear(): void;
  hasPending(): boolean;
}

export function createLiveOutputQueues(options: LiveOutputQueuesOptions = {}): LiveOutputQueues {
  const state: LiveQueuesState = {
    maxTerminalUnsentBytes: options.maxTerminalUnsentBytes ?? DEFAULT_MAX_TERMINAL_UNSENT_BYTES,
    roundRobinQuantumBytes: options.roundRobinQuantumBytes ?? DEFAULT_ROUND_ROBIN_QUANTUM_BYTES,
    onTerminalFlood: options.onTerminalFlood,
    queues: new Map(),
    floodedTerminals: new Set(),
  };
  return {
    enqueue: (terminalId: number, frame: Uint8Array): void => _enqueue(state, terminalId, frame),
    pumpTurn: (transport: Transport): LiveTurnOutcome => _pumpOneTurn(state, transport),
    dropTerminal: (terminalId: number): number => _dropTerminal(state, terminalId),
    appendExit: (id: number, frame: Uint8Array): boolean => _appendExit(state, id, frame),
    clear: (): void => {
      state.queues.clear();
      state.floodedTerminals.clear();
    },
    hasPending: (): boolean => state.queues.size > 0,
  };
}
