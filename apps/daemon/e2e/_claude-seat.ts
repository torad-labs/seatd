import type { SeatExit, SeatSignal } from "#features/seats/seat.types.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type { ProcessSpawnFailure, ProcessSpec, SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { ok, type Result } from "#kernel/result.ts";
import { type ClaudeBox, createClaudeBox } from "../src/composition/server-world/_claude-box-program.ts";
import type { BootOptions } from "./_harness.ts";

/*
 * A seat process that runs a program like Claude Code's or agy's prompt box in its terminal, for the turn inbox's
 * end-to-end tests: the daemon is real, its sockets are real, and only the PTY is a fake.
 */

const FIRST_PID = 930_000_000;
const COLUMNS = 80;
const ROWS = 24;

/** The terminal a program under test draws in. */
interface SeatTerminal {
  readonly columns: number;
  readonly rows: number;
  emit(chunk: Uint8Array): void;
}

/** A program that runs in a seat's terminal: it takes the bytes written there, and draws when it is told to begin. */
interface SeatProgram {
  input(bytes: Uint8Array): void;
  begin(): void;
}

function createProgramSeat<Program extends SeatProgram>(
  pid: number,
  createProgram: (terminal: SeatTerminal) => Program,
): { readonly program: Program; readonly seatProcess: SeatProcess } {
  let listener: ((chunk: Uint8Array) => void) | undefined;
  let resolveExit: (exit: SeatExit) => void = () => undefined;
  const exited = new Promise<SeatExit>((resolve) => {
    resolveExit = resolve;
  });
  const program = createProgram({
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
        queueMicrotask(() => program.begin());
      },
      [Symbol.dispose]: () => undefined,
    },
  };
}

/** The seat name the daemon put in the process's environment, or a placeholder where it put none. */
function seatNameOf(env: Readonly<Record<string, string | undefined>>): string {
  return env.TORAD_SEAT ?? "unnamed";
}

/** A launcher whose every seat runs a program of the test's, reachable by the seat name it was started under. */
function programSeatLauncher<Program extends SeatProgram>(
  programs: Map<string, Program>,
  createProgram: (terminal: SeatTerminal) => Program,
): NonNullable<BootOptions["launcher"]> {
  let nextPid = FIRST_PID;
  return () => ({
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const { program, seatProcess } = createProgramSeat(nextPid, createProgram);
      nextPid += 1;
      programs.set(seatNameOf(spec.env), program);
      return Promise.resolve(ok(seatProcess));
    },
  });
}

/** A launcher of Claude-like seats. */
function claudeSeatLauncher(programs: Map<string, ClaudeBox>): NonNullable<BootOptions["launcher"]> {
  return programSeatLauncher(programs, createClaudeBox);
}

export { claudeSeatLauncher, programSeatLauncher };
