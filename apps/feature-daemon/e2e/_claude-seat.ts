import type { SeatExit, SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { ok, type Result } from "#kernel/result.ts";
import { type ClaudeBox, createClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import type { BootOptions } from "./_harness.ts";

/*
 * A seat process that runs the Claude-like prompt box (_claude-box-program.ts) in its terminal, for the turn inbox's
 * end-to-end tests: the daemon is real, its sockets are real, and only the PTY is a fake.
 */

const FIRST_PID = 930_000_000;
const COLUMNS = 80;
const ROWS = 24;

function createClaudeSeat(pid: number): { readonly program: ClaudeBox; readonly seatProcess: SeatProcess } {
  let listener: ((chunk: Uint8Array) => void) | undefined;
  let resolveExit: (exit: SeatExit) => void = () => undefined;
  const exited = new Promise<SeatExit>((resolve) => {
    resolveExit = resolve;
  });
  const program = createClaudeBox({
    columns: COLUMNS,
    rows: ROWS,
    emit: (chunk: Uint8Array): void => listener?.(chunk),
  });
  return {
    program,
    seatProcess: {
      pid,
      exited,
      write: (bytes: Uint8Array): WriteOutcome => {
        program.input(bytes);
        return ok();
      },
      resize: () => undefined,
      signal: (signal: SeatSignal): void => {
        if (signal === "SIGKILL" || signal === "SIGTERM") {
          resolveExit({ code: undefined, signal });
        }
      },
      onData: (next: (chunk: Uint8Array) => void): void => {
        listener = next;
        // The first frame reaches the screen once the daemon has finished taking the process in.
        queueMicrotask(() => program.setWorking(false));
      },
      [Symbol.dispose]: () => undefined,
    },
  };
}

/** The seat name the daemon put in the process's environment, or a placeholder where it put none. */
function seatNameOf(env: Readonly<Record<string, string | undefined>>): string {
  return env.TORAD_SEAT ?? "unnamed";
}

/** A launcher of Claude-like seats, each reachable by the seat name it was started under. */
function claudeSeatLauncher(programs: Map<string, ClaudeBox>): NonNullable<BootOptions["launcher"]> {
  let nextPid = FIRST_PID;
  return () => ({
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const { program, seatProcess } = createClaudeSeat(nextPid);
      nextPid += 1;
      programs.set(seatNameOf(spec.env), program);
      return Promise.resolve(ok(seatProcess));
    },
  });
}

export { claudeSeatLauncher };
