import type { SeatExit, SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type {
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
  WriteOrigin,
} from "#features/seats/seat-launcher.port.ts";
import { ok, type Result } from "#kernel/result.ts";

function createSimProcess(options: { script: SimScript; pid: number }): SeatProcess {
  const { script, pid } = options;
  let listener: ((chunk: Uint8Array) => void) | undefined;
  let cursor = 0;
  let hasExited = false;
  let resolveExit: (exit: SeatExit) => void = () => undefined;
  const exited = new Promise<SeatExit>((resolve) => {
    resolveExit = resolve;
  });
  const exit = (value: SeatExit): void => {
    if (!hasExited) {
      hasExited = true;
      resolveExit(value);
    }
  };
  return {
    pid,
    exited,
    // Each write of the caller's plays the next turn; writes after the last turn do nothing
    // (`backends/sim/SimBackend.kt:132-142`). A terminal reply is the screen answering a query in a
    // turn's own output, not input, so it plays no turn.
    write: (_bytes: Uint8Array, origin: WriteOrigin): WriteOutcome => {
      const turn = script.turns[cursor];
      if (hasExited || turn === undefined || origin === "terminalReply") {
        return ok();
      }
      cursor += 1;
      listener?.(turn.output);
      if (turn.exitCode !== undefined) {
        exit({ code: turn.exitCode, signal: undefined });
      }
      return ok();
    },
    resize: () => undefined,
    // SIGKILL ends a sim seat, as the kernel ends any process and as the seat service's kill sends it;
    // the legacy's kill ends the seat too (`backends/sim/SimBackendVerbs.kt:19-24`). Any other signal
    // does nothing, as the legacy's signal verb does nothing (`SimBackendVerbs.kt:13-17`).
    signal: (signal: SeatSignal): void => {
      if (signal === "SIGKILL") {
        exit({ code: undefined, signal });
      }
    },
    onData: (next: (chunk: Uint8Array) => void): void => {
      if (listener !== undefined) {
        throw new Error("a seat process takes exactly one data listener");
      }
      listener = next;
      // What the program draws as it starts, before anything is written to it, reaches the screen after the
      // daemon has finished taking the process in, as a real program's first output does.
      const { start } = script;
      if (start !== undefined) {
        queueMicrotask(() => {
          if (!hasExited) {
            next(start);
          }
        });
      }
    },
    [Symbol.dispose]: () => undefined,
  };
}

/** One scripted turn (`backends/sim/SimBackend.kt:26-32`). */
export interface SimTurn {
  readonly output: Uint8Array;
  /** Exit with this code once the turn's output is written. */
  readonly exitCode: number | undefined;
}

/** What one sim seat plays. */
export interface SimScript {
  /** What the program draws as it starts, before any write. Absent, it draws nothing until its first turn. */
  readonly start?: Uint8Array | undefined;
  readonly turns: readonly SimTurn[];
}

export interface SimBackendDeps {
  /** Chooses the script for each spawn, for example by its provider or arguments. */
  scriptFor(spec: ProcessSpec): SimScript;
  /** Pids count up from here. A daemon signals the host by pid, so they start past the largest a kernel issues, 4194304. */
  readonly firstPid: number;
}

/** Scripted seats with no process behind them, chosen in the test root (docs/architecture.md, sim-backend). */
export function createSimBackend(deps: SimBackendDeps): SeatLauncher {
  let spawned = 0;
  return {
    spawn(spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> {
      const pid = deps.firstPid + spawned;
      spawned += 1;
      return Promise.resolve(ok(createSimProcess({ script: deps.scriptFor(spec), pid })));
    },
  };
}
