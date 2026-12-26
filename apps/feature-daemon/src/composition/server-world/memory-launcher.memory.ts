import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type { HeldAnswer, MemoryProcess, SeatLauncherMemory } from "#features/seats/seat-launcher.memory.ts";
import type {
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
  WriteOrigin,
} from "#features/seats/seat-launcher.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { ok, type Result } from "#kernel/result.ts";

/** What the test has told the launcher to do to the processes it starts. */
interface LauncherFaults {
  thrown: string | undefined;
  isExitingNextSpawn: boolean;
  readonly brokenResizes: Set<number>;
  readonly brokenWrites: Set<number>;
  readonly programs: Map<number, (bytes: Uint8Array) => void>;
}

/** The process the service holds: the real memory process, behind the faults the test has set. */
function faultingProcess(child: SeatProcess, inner: SeatLauncherMemory, faults: LauncherFaults): SeatProcess {
  if (faults.isExitingNextSpawn) {
    faults.isExitingNextSpawn = false;
    inner.processes
      .find((started: MemoryProcess) => started.pid === child.pid)
      ?.exit({ code: 1, signal: undefined });
  }
  return {
    pid: child.pid,
    exited: child.exited,
    write: (bytes: Uint8Array, origin: WriteOrigin): WriteOutcome => {
      if (faults.brokenWrites.has(child.pid)) {
        throw new Error("memory: the terminal refused the write");
      }
      const written = child.write(bytes, origin);
      if (written.ok && origin !== "terminalReply") {
        faults.programs.get(child.pid)?.(bytes);
      }
      return written;
    },
    resize: (size: GridSize): void => {
      if (faults.brokenResizes.has(child.pid)) {
        throw new Error("memory: the terminal refused the resize");
      }
      child.resize(size);
    },
    stopExact: (clock: Clock): Promise<boolean> => child.stopExact?.(clock) ?? Promise.resolve(false),
    signal: (signal: SeatSignal) => child.signal(signal),
    onData: (listener: (chunk: Uint8Array) => void) => child.onData(listener),
    inputRefusal: (byteLength: number) => child.inputRefusal?.(byteLength),
    onOutputGap: (listener: () => void) => child.onOutputGap?.(listener),
    [Symbol.dispose]: () => child[Symbol.dispose](),
  };
}

async function spawnFaulting(
  spec: ProcessSpec,
  inner: SeatLauncherMemory,
  faults: LauncherFaults,
): Promise<Result<SeatProcess, ProcessSpawnFailure>> {
  if (faults.thrown !== undefined) {
    const message = faults.thrown;
    faults.thrown = undefined;
    throw new Error(message);
  }
  const launched = await inner.spawn(spec);
  if (!launched.ok) {
    return launched;
  }
  return ok(faultingProcess(launched.value, inner, faults));
}

/** The PTY: processes the test drives by hand, and the faults the terminal library can give. */
export interface MemoryLauncher extends SeatLauncher {
  /** Every process started, oldest first. */
  readonly processes: readonly MemoryProcess[];
  /** The next spawn fails with `reason`, as a PTY that could not be opened. */
  failNextSpawn(reason: string): void;
  /** The next spawn answers only once its answer is given. */
  holdNextSpawn(): HeldAnswer;
  /** The next spawn throws, as a terminal library that broke under the call. */
  throwNextSpawn(message: string): void;
  /** Every later resize of this process's terminal throws, as a failed window-size ioctl. */
  breakResizes(pid: number): void;
  /** Every later write to this process's terminal throws, as a write to a terminal that closed under it. */
  breakWrites(pid: number): void;
  /** Writes to this process's terminal land again. */
  repairWrites(pid: number): void;
  /**
   * The program behind this process: it is handed every write a caller makes to its terminal, the
   * screen's replies left out, as the bytes reach it, and answers through the process's output.
   */
  runProgram(pid: number, onInput: (bytes: Uint8Array) => void): void;
  /** The next process started exits with code 1 as soon as it starts, as a harness that dies at launch. */
  exitNextSpawn(): void;
}

export function createMemoryLauncher(inner: SeatLauncherMemory): MemoryLauncher {
  const faults: LauncherFaults = {
    thrown: undefined,
    isExitingNextSpawn: false,
    brokenResizes: new Set<number>(),
    brokenWrites: new Set<number>(),
    programs: new Map<number, (bytes: Uint8Array) => void>(),
  };
  return {
    get processes(): readonly MemoryProcess[] {
      return inner.processes;
    },
    failNextSpawn: (reason: string) => inner.failNextSpawn(reason),
    holdNextSpawn: () => inner.holdNextSpawn(),
    throwNextSpawn: (message: string): void => {
      faults.thrown = message;
    },
    breakResizes: (pid: number): void => {
      faults.brokenResizes.add(pid);
    },
    breakWrites: (pid: number): void => {
      faults.brokenWrites.add(pid);
    },
    repairWrites: (pid: number): void => {
      faults.brokenWrites.delete(pid);
    },
    runProgram: (pid: number, onInput: (bytes: Uint8Array) => void): void => {
      faults.programs.set(pid, onInput);
    },
    exitNextSpawn: (): void => {
      faults.isExitingNextSpawn = true;
    },
    spawn: (spec: ProcessSpec) => spawnFaulting(spec, inner, faults),
  };
}
