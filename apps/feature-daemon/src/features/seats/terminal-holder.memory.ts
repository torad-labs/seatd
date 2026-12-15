import type { GridSize } from "#kernel/grid-size.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type {
  HolderConnection,
  HolderEvents,
  HolderIdentity,
  HolderRefusal,
  ScreenCheckpoint,
  StartedTerminal,
  TerminalHolder,
  TerminalSpawn,
} from "./terminal-holder.port.ts";
import {
  type Controller,
  emitOutput,
  endTerminal,
  type HolderState,
  HUNG_UP,
  heldOf,
  live,
  releaseTerminal,
  resizeTerminal,
  signalTerminal,
  startTerminal,
  type TerminalHolderMemoryOptions,
  type TerminalState,
  takeCheckpoint,
} from "./terminal-holder-terminals.memory.ts";

/*
 * The terminal holder in memory, with the holder's own rules (20-terminal-holder.md sections 2 to 5):
 * one controller at a time, a new one superseding the last; every terminal and its replay kept across
 * a detach and a lost connection; an instance per holder life; and the replay of section 5, the last
 * checkpoint and then every chunk and resize after it, up to the cap, past which the oldest bytes and
 * the checkpoint go and the replay is marked truncated. The processes have no program behind them:
 * the test writes their output and ends them.
 */

/** How long a stopping holder gives its processes before SIGKILL, as the real one does (section 3). */
const STOP_DEADLINE_MS = 10_000;

function identityOf(options: TerminalHolderMemoryOptions, life: number): HolderIdentity {
  return {
    instance: `memory-holder-${life}`,
    pid: options.holderPid + life - 1,
    startedAt: options.now(),
    replayBytes: options.replayBytes,
  };
}

/** The calls of one connection. Each does nothing once the connection is closed. */
function connectionOf(state: HolderState, controller: Controller): HolderConnection {
  const terminalOf = (id: number): TerminalState | undefined => {
    if (!controller.isOpen) {
      return undefined;
    }
    return state.terminals.get(id);
  };
  return {
    identity: state.identity,
    held: [...state.terminals.values()].map(heldOf),
    spawn: (spawn: TerminalSpawn): Promise<Result<StartedTerminal, { reason: string }>> => {
      if (!controller.isOpen) {
        return Promise.resolve(err({ reason: "the connection to the terminal holder ended" }));
      }
      return Promise.resolve(startTerminal(state, spawn));
    },
    write: (id: number, bytes: Uint8Array): void => {
      terminalOf(id)?.written.push(bytes);
    },
    resize: (id: number, size: GridSize): void => {
      const terminal = terminalOf(id);
      if (terminal !== undefined) {
        resizeTerminal(terminal, size);
      }
    },
    signal: (id: number, signal: SeatSignal): void => {
      if (controller.isOpen) {
        signalTerminal(state, { id, signal });
      }
    },
    stopExact: (id: number): Promise<boolean> =>
      Promise.resolve(controller.isOpen && signalTerminal(state, { id, signal: "SIGKILL" })),
    checkpoint: (id: number, checkpoint: ScreenCheckpoint): void => {
      const terminal = terminalOf(id);
      if (terminal !== undefined) {
        takeCheckpoint(terminal, checkpoint);
      }
    },
    release: (id: number): void => {
      if (controller.isOpen) {
        releaseTerminal(state, id);
      }
    },
    detach: (): void => {
      controller.isOpen = false;
    },
  };
}

function connectController(
  state: HolderState,
  events: HolderEvents,
): Result<HolderConnection, HolderRefusal> {
  if (!(state.isReachable && state.isUp)) {
    return err({ kind: "unreachable", reason: "no terminal holder answers" });
  }
  const previous = live(state);
  if (previous !== undefined) {
    previous.isOpen = false;
    previous.events.disconnected({ kind: "superseded" });
  }
  const controller: Controller = { events, isOpen: true };
  state.controller = controller;
  state.connections += 1;
  return ok(connectionOf(state, controller));
}

function loseController(state: HolderState, reason: string): void {
  const controller = live(state);
  if (controller !== undefined) {
    controller.isOpen = false;
    controller.events.disconnected({ kind: "lost", reason });
  }
}

/** Every process ends with its terminal, unheard when `isHeard` is false, and the holder forgets them all. */
function closeEveryTerminal(state: HolderState, options: { readonly isHeard: boolean }): void {
  for (const terminal of [...state.terminals.values()]) {
    if (options.isHeard) {
      endTerminal(state, { terminal, exit: HUNG_UP });
    } else if (terminal.exit === undefined) {
      terminal.exit = HUNG_UP;
    }
    terminal.isOpen = false;
  }
  state.terminals.clear();
}

function memoryTerminalOf(state: HolderState, terminal: TerminalState): MemoryTerminal {
  return {
    id: terminal.id,
    pid: terminal.pid,
    spawn: terminal.spawn,
    spawnedAt: terminal.spawnedAt,
    get size(): GridSize {
      return terminal.size;
    },
    get offset(): number {
      return terminal.replay.endOffset;
    },
    get exit(): SeatExit | undefined {
      return terminal.exit;
    },
    written: terminal.written,
    signals: terminal.signals,
    get checkpoint(): ScreenCheckpoint | undefined {
      return terminal.checkpoint;
    },
    get isOpen(): boolean {
      return terminal.isOpen;
    },
    emit: (chunk: Uint8Array): void => {
      emitOutput(state, { terminal, chunk });
    },
    end: (exit: SeatExit): void => {
      endTerminal(state, { terminal, exit });
    },
  };
}

/** The holder in its first life: up, answering, and holding nothing. */
function firstLifeOf(options: TerminalHolderMemoryOptions): HolderState {
  return {
    options,
    terminals: new Map(),
    identity: identityOf(options, 1),
    life: 1,
    nextId: 1,
    nextPid: options.firstPid,
    controller: undefined,
    connections: 0,
    isReachable: true,
    isUp: true,
    spawnFailure: undefined,
  };
}

/** The test's view of each terminal, the same one each time it asks. */
function viewsOf(state: HolderState): (terminal: TerminalState) => MemoryTerminal {
  const views = new WeakMap<TerminalState, MemoryTerminal>();
  return (terminal: TerminalState): MemoryTerminal => {
    const known = views.get(terminal);
    if (known !== undefined) {
      return known;
    }
    const view = memoryTerminalOf(state, terminal);
    views.set(terminal, view);
    return view;
  };
}

/** One terminal the memory holder holds. */
export interface MemoryTerminal {
  readonly id: number;
  readonly pid: number;
  /** What the controller asked for. */
  readonly spawn: TerminalSpawn;
  readonly spawnedAt: number;
  readonly size: GridSize;
  /** The bytes the terminal has read. */
  readonly offset: number;
  /** How the process ended, or undefined while it runs. */
  readonly exit: SeatExit | undefined;
  /** Every write the terminal received, in order. */
  readonly written: readonly Uint8Array[];
  readonly signals: readonly SeatSignal[];
  /** The last checkpoint the holder took, or undefined when it holds none. */
  readonly checkpoint: ScreenCheckpoint | undefined;
  /** False once a release or the holder's end closed the terminal. */
  readonly isOpen: boolean;
  /** The process writes `chunk` to its terminal. Ignored once it has exited. */
  emit(chunk: Uint8Array): void;
  /** The process ends. Only the first end counts. */
  end(exit: SeatExit): void;
}

export interface TerminalHolderMemory extends TerminalHolder {
  /** Every terminal held now, oldest first. A release forgets one, and the holder's end forgets them all. */
  readonly terminals: readonly MemoryTerminal[];
  readonly identity: HolderIdentity;
  /** Whether a controller is connected now. */
  readonly isControlled: boolean;
  /** How many connections this life of the holder took. */
  readonly connections: number;
  /** While false, nothing answers a connect, as a holder that is down or not yet listening. */
  isReachable: boolean;
  /** The next spawn is refused with `reason`. */
  failNextSpawn(reason: string): void;
  /** The connection breaks. The holder keeps every terminal, and the controller hears it lost. */
  dropConnection(): void;
  /**
   * SIGTERM: the controller hears `stopping`, every open terminal closes and its process ends hung up,
   * each exit reported, and then the holder is gone and nothing answers.
   */
  stop(): void;
  /** The holder dies at once: every process ends with it, the controller hears the connection lost, and nothing answers. */
  crash(): void;
  /** A new life of the holder: a new instance and pid, no terminals, answering again. */
  start(): void;
}

/** A holder whose processes the test drives by hand. */
export function createTerminalHolderMemory(options: TerminalHolderMemoryOptions): TerminalHolderMemory {
  const state = firstLifeOf(options);
  const viewOf = viewsOf(state);
  return {
    get terminals(): readonly MemoryTerminal[] {
      return [...state.terminals.values()].map(viewOf);
    },
    get identity(): HolderIdentity {
      return state.identity;
    },
    get isControlled(): boolean {
      return live(state) !== undefined;
    },
    get connections(): number {
      return state.connections;
    },
    get isReachable(): boolean {
      return state.isReachable;
    },
    set isReachable(isReachable: boolean) {
      state.isReachable = isReachable;
    },
    connect: (events: HolderEvents): Promise<Result<HolderConnection, HolderRefusal>> =>
      Promise.resolve(connectController(state, events)),
    failNextSpawn: (reason: string): void => {
      state.spawnFailure = reason;
    },
    dropConnection: (): void => {
      loseController(state, "the connection to the terminal holder broke");
    },
    // The holder is down before its controller hears the connection lost, as a real one's socket is gone
    // by then: a controller that reconnects at once is refused, and reaches only the holder's next life.
    stop: (): void => {
      live(state)?.events.stopping(STOP_DEADLINE_MS);
      closeEveryTerminal(state, { isHeard: true });
      state.isUp = false;
      loseController(state, "the terminal holder stopped");
    },
    crash: (): void => {
      closeEveryTerminal(state, { isHeard: false });
      state.isUp = false;
      loseController(state, "the terminal holder ended");
    },
    start: (): void => {
      closeEveryTerminal(state, { isHeard: false });
      state.life += 1;
      state.nextId = 1;
      state.identity = identityOf(options, state.life);
      state.connections = 0;
      state.isUp = true;
    },
  };
}
