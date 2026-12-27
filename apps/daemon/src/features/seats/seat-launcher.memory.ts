import type { GridSize } from "#kernel/grid-size.ts";
import type { InputRefusal } from "#kernel/input-refusal.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type { WriteOutcome } from "./seat-input.types.ts";
import type {
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
  WriteOrigin,
} from "./seat-launcher.port.ts";

/** SIGKILL ends a process the way the kernel would. Other signals are only recorded. */
const KILLING_SIGNAL: SeatSignal = "SIGKILL";

/** What a memory process keeps between its calls. */
interface ProcessState {
  readonly written: Uint8Array[];
  readonly replies: Uint8Array[];
  readonly signals: SeatSignal[];
  size: GridSize;
  listener: ((chunk: Uint8Array) => void) | undefined;
  hasExited: boolean;
  isDisposed: boolean;
  /** Why the terminal takes no input just now, as a holder that is away would not. */
  refusal: InputRefusal | undefined;
  /** Who hears that output was dropped before it reached the seat, as a holder's flood isolation reports it. */
  gapListener: (() => void) | undefined;
  /** Whether its exit is no longer reported as it happens, as when the holder that holds it stops answering. */
  isUnreportable: boolean;
  /** Who hears that its exit stopped being reportable. */
  readonly unreportable: Set<() => void>;
  resolveExit(exit: SeatExit): void;
}

function endProcess(state: ProcessState, value: SeatExit): void {
  if (state.hasExited) {
    return;
  }
  state.hasExited = true;
  state.resolveExit(value);
}

function writeBytes(state: ProcessState, bytes: Uint8Array, origin: WriteOrigin): WriteOutcome {
  if (state.refusal !== undefined) {
    return err(state.refusal);
  }
  state.written.push(bytes);
  if (origin === "terminalReply") {
    state.replies.push(bytes);
  }
  return ok();
}

function signalProcess(state: ProcessState, signal: SeatSignal): void {
  if (state.isUnreportable) {
    return;
  }
  state.signals.push(signal);
  if (signal === KILLING_SIGNAL) {
    endProcess(state, { code: undefined, signal });
  }
}

function listenTo(state: ProcessState, next: (chunk: Uint8Array) => void): void {
  if (state.listener !== undefined) {
    throw new Error("a seat process takes exactly one data listener");
  }
  state.listener = next;
}

function emitChunk(state: ProcessState, chunk: Uint8Array): void {
  if (!state.hasExited) {
    state.listener?.(chunk);
  }
}

/** Whether its exit is reported as it happens, who hears that it stopped being, and the test's hand that stops it. */
function reportsOf(
  state: ProcessState,
): Pick<MemoryProcess, "isReportable" | "onUnreportable" | "loseReports"> {
  return {
    isReportable: (): boolean => !state.isUnreportable,
    onUnreportable: (listener: () => void): (() => void) => {
      state.unreportable.add(listener);
      return (): void => {
        state.unreportable.delete(listener);
      };
    },
    loseReports: (): void => {
      state.isUnreportable = true;
      for (const listener of [...state.unreportable]) {
        listener();
      }
    },
  };
}

/** Where the process reports output dropped before the seat read it, and the test's hand that drops it. */
function outputGapsOf(state: ProcessState): Pick<MemoryProcess, "onOutputGap" | "dropOutput"> {
  return {
    onOutputGap: (listener: () => void): void => {
      state.gapListener = listener;
    },
    dropOutput: (): void => {
      state.gapListener?.();
    },
  };
}

function startingState(spec: ProcessSpec): ProcessState {
  return {
    written: [],
    replies: [],
    signals: [],
    size: spec.size,
    listener: undefined,
    hasExited: false,
    isDisposed: false,
    refusal: undefined,
    gapListener: undefined,
    isUnreportable: false,
    unreportable: new Set(),
    resolveExit: () => undefined,
  };
}

function createMemoryProcess(spec: ProcessSpec, pid: number): MemoryProcess {
  const state = startingState(spec);
  const exited = new Promise<SeatExit>((resolve) => {
    state.resolveExit = resolve;
  });
  return {
    pid,
    spec,
    exited,
    written: state.written,
    replies: state.replies,
    signals: state.signals,
    get size(): GridSize {
      return state.size;
    },
    get hasExited(): boolean {
      return state.hasExited;
    },
    get isDisposed(): boolean {
      return state.isDisposed;
    },
    write: (bytes: Uint8Array, origin: WriteOrigin): WriteOutcome => writeBytes(state, bytes, origin),
    // Answers whatever the test set, holderLost included, though the real probe never does: a probe sends nothing,
    // so it cannot lose bytes mid-send.
    inputRefusal: (): InputRefusal | undefined => state.refusal,
    refuseInput: (reason: InputRefusal | undefined): void => {
      state.refusal = reason;
    },
    resize: (next: GridSize): void => {
      state.size = next;
    },
    stopExact: (): Promise<boolean> => {
      if (state.hasExited || state.isUnreportable) {
        return Promise.resolve(false);
      }
      signalProcess(state, "SIGKILL");
      return Promise.resolve(true);
    },
    signal: (signal: SeatSignal): void => {
      signalProcess(state, signal);
    },
    onData: (next: (chunk: Uint8Array) => void): void => {
      listenTo(state, next);
    },
    ...outputGapsOf(state),
    ...reportsOf(state),
    emit: (chunk: Uint8Array): void => {
      emitChunk(state, chunk);
    },
    exit: (value: SeatExit): void => {
      endProcess(state, value);
    },
    [Symbol.dispose]: (): void => {
      state.isDisposed = true;
    },
  };
}

/** A process with no program behind it. Whoever holds it writes its output and ends it. */
export interface MemoryProcess extends SeatProcess {
  readonly spec: ProcessSpec;
  /** Every write the seat's terminal received, the caller's and the screen's replies alike, in order. */
  readonly written: readonly Uint8Array[];
  /** The writes that were the screen's replies to the program's own queries, in order. */
  readonly replies: readonly Uint8Array[];
  readonly size: GridSize;
  readonly signals: readonly SeatSignal[];
  readonly hasExited: boolean;
  readonly isDisposed: boolean;
  /** The process writes `chunk` to its terminal. Ignored once it has exited. */
  emit(chunk: Uint8Array): void;
  /** The terminal takes no input, for `reason`, until this is called with undefined. A refused write is not kept. */
  refuseInput(reason: InputRefusal | undefined): void;
  /** Output the program wrote was dropped before the seat read it: the seat hears an output gap, as from a holder. */
  dropOutput(): void;
  /** The process ends. Only the first exit counts. */
  exit(exit: SeatExit): void;
  /**
   * Its exit is no longer reported as it happens, nor any signal delivered, as when the holder that holds it stops
   * answering: whoever listens hears it at once.
   */
  loseReports(): void;
}

/** A spawn whose answer waits, as a terminal held across a socket answers in a later turn. */
export interface HeldAnswer {
  /** The launcher answers now: it starts the process, or refuses it if a failure is set by then. */
  answer(): void;
}

export interface SeatLauncherMemory extends SeatLauncher {
  /** Every process started, oldest first. */
  readonly processes: readonly MemoryProcess[];
  /** What each refused spawn asked the PTY for, oldest first, as a PTY that failed would have seen it. */
  readonly refused: readonly ProcessSpec[];
  /** The next spawn fails with `reason`. */
  failNextSpawn(reason: string): void;
  /** The next spawn answers only once its answer is given. */
  holdNextSpawn(): HeldAnswer;
}

/** A launcher whose processes the caller drives by hand. Pids count up from `firstPid`. */
export function createSeatLauncherMemory(options: { readonly firstPid: number }): SeatLauncherMemory {
  const processes: MemoryProcess[] = [];
  const refused: ProcessSpec[] = [];
  let failure: string | undefined;
  let held: Promise<void> | undefined;
  const answerNow = (spec: ProcessSpec): Result<SeatProcess, ProcessSpawnFailure> => {
    if (failure !== undefined) {
      const reason = failure;
      failure = undefined;
      refused.push(spec);
      return err({ kind: "launchFailed", reason });
    }
    const seatProcess = createMemoryProcess(spec, options.firstPid + processes.length);
    processes.push(seatProcess);
    return ok(seatProcess);
  };
  return {
    processes,
    refused,
    failNextSpawn: (reason: string): void => {
      failure = reason;
    },
    holdNextSpawn: (): HeldAnswer => {
      let release = (): void => undefined;
      held = new Promise<void>((resolve) => {
        release = resolve;
      });
      return { answer: () => release() };
    },
    spawn: async (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const wait = held;
      held = undefined;
      if (wait !== undefined) {
        await wait;
      }
      return answerNow(spec);
    },
  };
}
