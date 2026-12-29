import type { Transport } from "./socket-listener.port.ts";

/*
 * Per-terminal bounded live PTY output queues with O(1) fair round-robin scheduling and throttled per-episode
 * flood notices. A flooding terminal drops only its own oldest unread frames so its newest output catches up
 * cleanly without blocking healthy terminals or dropping the shared controller connection.
 */

const MAX_TERMINAL_UNSENT_DEFAULT = 2_097_152;
const ROUND_ROBIN_QUANTUM_DEFAULT = 65_536;
const COMPACT_AFTER_TERMINAL_FRAMES = 128;

interface TerminalQueue {
  frames: Uint8Array[];
  head: number;
  unsentBytes: number;
  /** The terminal's exit frame, which no later output evicts. */
  exit: Uint8Array | undefined;
}

interface FloodEpisode {
  droppedBytes: number;
  hasNotified: boolean;
}

interface LiveQueuesState {
  readonly maxTerminalUnsentBytes: number;
  readonly roundRobinQuantumBytes: number;
  readonly onTerminalFlood: ((notice: TerminalFloodNotice) => void) | undefined;
  readonly queues: Map<number, TerminalQueue>;
  /** Insertion-ordered Set gives O(1) front lookup, O(1) mid-ring deletion, and O(1) back rotation. */
  readonly activeTerminals: Set<number>;
  readonly floodEpisodes: Map<number, FloodEpisode>;
  totalUnsentBytes: number;
}

function _compactQueue(queue: TerminalQueue): void {
  if (queue.head >= COMPACT_AFTER_TERMINAL_FRAMES && queue.head * 2 >= queue.frames.length) {
    queue.frames = queue.frames.slice(queue.head);
    queue.head = 0;
  }
}

function _evictOldestToFit(state: LiveQueuesState, queue: TerminalQueue, neededBytes: number): number {
  let evictedBytes = 0;
  let passedExit: Uint8Array | undefined;
  while (queue.head < queue.frames.length && queue.unsentBytes + neededBytes > state.maxTerminalUnsentBytes) {
    const oldest = queue.frames[queue.head];
    queue.head += 1;
    if (oldest !== undefined && oldest === queue.exit) {
      passedExit = oldest;
    } else if (oldest !== undefined) {
      queue.unsentBytes -= oldest.byteLength;
      state.totalUnsentBytes -= oldest.byteLength;
      evictedBytes += oldest.byteLength;
    }
  }
  if (passedExit !== undefined) {
    // Everything before the exit is gone, so it leads what is left.
    queue.head -= 1;
    queue.frames[queue.head] = passedExit;
  }
  _compactQueue(queue);
  return evictedBytes;
}

function _recordFlood(state: LiveQueuesState, terminalId: number, evictedBytes: number): void {
  let episode = state.floodEpisodes.get(terminalId);
  if (episode === undefined) {
    episode = { droppedBytes: 0, hasNotified: false };
    state.floodEpisodes.set(terminalId, episode);
  }
  episode.droppedBytes += evictedBytes;
  if (!episode.hasNotified) {
    episode.hasNotified = true;
    state.onTerminalFlood?.({ terminalId, droppedBytes: episode.droppedBytes });
  }
}

function _enqueue(state: LiveQueuesState, terminalId: number, frame: Uint8Array): void {
  let queue = state.queues.get(terminalId);
  let evictedBytes = 0;
  if (queue !== undefined) {
    evictedBytes = _evictOldestToFit(state, queue, frame.byteLength);
  }
  if (frame.byteLength > state.maxTerminalUnsentBytes) {
    evictedBytes += frame.byteLength;
    if (queue !== undefined && queue.head >= queue.frames.length) {
      state.queues.delete(terminalId);
      state.activeTerminals.delete(terminalId);
    }
    _recordFlood(state, terminalId, evictedBytes);
    return;
  }
  if (queue === undefined) {
    queue = { frames: [], head: 0, unsentBytes: 0, exit: undefined };
    state.queues.set(terminalId, queue);
  }
  queue.frames.push(frame);
  queue.unsentBytes += frame.byteLength;
  state.totalUnsentBytes += frame.byteLength;
  state.activeTerminals.add(terminalId);
  if (evictedBytes > 0) {
    _recordFlood(state, terminalId, evictedBytes);
  }
}

function _finishTurn(state: LiveQueuesState, terminalId: number, shouldRotate: boolean): void {
  const queue = state.queues.get(terminalId);
  if (queue === undefined || queue.head >= queue.frames.length) {
    state.queues.delete(terminalId);
    state.activeTerminals.delete(terminalId);
    state.floodEpisodes.delete(terminalId);
    return;
  }
  _compactQueue(queue);
  if (shouldRotate) {
    state.activeTerminals.delete(terminalId);
    state.activeTerminals.add(terminalId);
  }
}

function _consumeFront(state: LiveQueuesState, queue: TerminalQueue, frame: Uint8Array): void {
  queue.head += 1;
  queue.unsentBytes -= frame.byteLength;
  state.totalUnsentBytes -= frame.byteLength;
}

function _pumpOneTurn(state: LiveQueuesState, transport: Transport): LiveTurnOutcome {
  const terminalId = state.activeTerminals.values().next().value;
  if (terminalId === undefined) {
    return { kind: "empty" };
  }
  const queue = state.queues.get(terminalId);
  if (queue === undefined) {
    state.activeTerminals.delete(terminalId);
    return { kind: "continued" };
  }
  let writtenThisTurn = 0;
  while (writtenThisTurn < state.roundRobinQuantumBytes) {
    const frame = queue.frames[queue.head];
    if (frame === undefined) {
      _finishTurn(state, terminalId, false);
      return { kind: "continued" };
    }
    const taken = transport.write(frame);
    if (taken === frame.byteLength) {
      _consumeFront(state, queue, frame);
      writtenThisTurn += taken;
    } else if (taken === 0) {
      _finishTurn(state, terminalId, writtenThisTurn > 0);
      return { kind: "backpressured" };
    } else {
      _consumeFront(state, queue, frame);
      _finishTurn(state, terminalId, true);
      return { kind: "partial", remaining: frame.subarray(taken) };
    }
  }
  _finishTurn(state, terminalId, true);
  return { kind: "continued" };
}

function _dropTerminal(state: LiveQueuesState, terminalId: number): number {
  const queue = state.queues.get(terminalId);
  state.queues.delete(terminalId);
  state.activeTerminals.delete(terminalId);
  state.floodEpisodes.delete(terminalId);
  if (queue === undefined) {
    return 0;
  }
  const droppedBytes = queue.unsentBytes;
  state.totalUnsentBytes -= droppedBytes;
  return droppedBytes;
}

/** Keep a healthy tail in the fair ring. One final exit frame may follow it without evicting any data. */
function _appendExit(state: LiveQueuesState, id: number, frame: Uint8Array): boolean {
  const queue = state.queues.get(id);
  if (queue === undefined || state.floodEpisodes.has(id)) {
    return false;
  }
  queue.frames.push(frame);
  queue.exit = frame;
  queue.unsentBytes += frame.byteLength;
  state.totalUnsentBytes += frame.byteLength;
  return true;
}

/** Default unread live output cap per terminal: 2 MiB. */
export const DEFAULT_MAX_TERMINAL_UNSENT_BYTES: number = MAX_TERMINAL_UNSENT_DEFAULT;
/** Default live bytes drained from one terminal per round-robin turn: 64 KiB. */
export const DEFAULT_ROUND_ROBIN_QUANTUM_BYTES: number = ROUND_ROBIN_QUANTUM_DEFAULT;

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
  unsentBytes(): number;
  terminalUnsentBytes(terminalId: number): number;
  activeTerminalCount(): number;
  hasPending(): boolean;
}

export function createLiveOutputQueues(options: LiveOutputQueuesOptions = {}): LiveOutputQueues {
  const state: LiveQueuesState = {
    maxTerminalUnsentBytes: options.maxTerminalUnsentBytes ?? MAX_TERMINAL_UNSENT_DEFAULT,
    roundRobinQuantumBytes: options.roundRobinQuantumBytes ?? ROUND_ROBIN_QUANTUM_DEFAULT,
    onTerminalFlood: options.onTerminalFlood,
    queues: new Map(),
    activeTerminals: new Set(),
    floodEpisodes: new Map(),
    totalUnsentBytes: 0,
  };
  return {
    enqueue: (terminalId: number, frame: Uint8Array): void => _enqueue(state, terminalId, frame),
    pumpTurn: (transport: Transport): LiveTurnOutcome => _pumpOneTurn(state, transport),
    dropTerminal: (terminalId: number): number => _dropTerminal(state, terminalId),
    appendExit: (id: number, frame: Uint8Array): boolean => _appendExit(state, id, frame),
    clear: (): void => {
      state.queues.clear();
      state.activeTerminals.clear();
      state.floodEpisodes.clear();
      state.totalUnsentBytes = 0;
    },
    unsentBytes: (): number => state.totalUnsentBytes,
    terminalUnsentBytes: (terminalId: number): number => state.queues.get(terminalId)?.unsentBytes ?? 0,
    activeTerminalCount: (): number => state.activeTerminals.size,
    hasPending: (): boolean => state.activeTerminals.size > 0,
  };
}
