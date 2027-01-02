import { killProcessExactly, processExitOf } from "@seatd/host/exact-stop";
import { codeOf, hasErrorCode, messageOf } from "@seatd/protocol/thrown-error";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { SeatExecPipe, TerminalCommand } from "#features/seats/seat-exec-pipe.port.ts";
import type { WriteOutcome } from "#features/seats/seat-input.types.ts";
import type {
  ProcessExit,
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
} from "#features/seats/seat-launcher.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { SEAT_TERMINAL_NAME, seatTerminalEnv } from "#kernel/seat-terminal-env.ts";

type ChunkListener = (chunk: Uint8Array) => void;

/**
 * Where the PTY's data callback delivers. The callback exists before the process does, and the
 * listener arrives after `spawn` returns, so chunks that come in between wait here and reach the
 * listener first, in order.
 */
interface Inbox {
  receive(chunk: Uint8Array): void;
  attach(listener: ChunkListener): void;
}

function createInbox(): Inbox {
  const waiting: Uint8Array[] = [];
  let listener: ChunkListener | undefined;
  return {
    receive: (chunk: Uint8Array): void => {
      if (listener === undefined) {
        waiting.push(chunk);
      } else {
        listener(chunk);
      }
    },
    attach: (next: ChunkListener): void => {
      if (listener !== undefined) {
        throw new Error("a seat process takes exactly one data listener");
      }
      listener = next;
      for (const chunk of waiting.splice(0)) {
        next(chunk);
      }
    },
  };
}

const EXPECTED_PTY_RACE_CODES: ReadonlySet<string> = new Set([
  "EBADF",
  "EIO",
  "EPIPE",
  "ENXIO",
  "EINVAL",
  "ESRCH",
  "ENOTTY",
  "ERR_TERMINAL_CLOSED",
]);

function isExpectedPtyRace(error: unknown): boolean {
  if (hasErrorCode(error, EXPECTED_PTY_RACE_CODES)) {
    return true;
  }
  const message = messageOf(error).toLowerCase();
  return message.includes("closed") || message.includes("exited");
}

function isExpectedSignalRace(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ESRCH" || code === "EPERM" || messageOf(error).toLowerCase().includes("exited");
}

function createSeatProcess(options: {
  readonly subprocess: Bun.Subprocess;
  readonly terminal: Bun.Terminal;
  readonly inbox: Inbox;
}): SeatProcess {
  const { subprocess, terminal, inbox } = options;
  let isClosed = false;
  let hasExited = false;
  const exited = subprocess.exited.then((): ProcessExit => {
    hasExited = true;
    return processExitOf(subprocess);
  });
  return {
    pid: subprocess.pid,
    // A real terminal takes the caller's keys and the screen's replies alike: both are bytes on the PTY.
    write: (bytes: Uint8Array): WriteOutcome => {
      if (isClosed || hasExited) {
        return err("terminalClosed");
      }
      try {
        terminal.write(bytes);
      } catch (error) {
        if (!isExpectedPtyRace(error)) {
          throw error;
        }
        return err("terminalClosed");
      }
      return ok();
    },
    resize: (size: GridSize): void => {
      if (isClosed || hasExited) {
        return;
      }
      try {
        terminal.resize(size.cols, size.rows);
      } catch (error) {
        if (!isExpectedPtyRace(error)) {
          throw error;
        }
      }
    },
    stopExact: async (clock: Clock): Promise<boolean> => (await killProcessExactly(subprocess, { clock })).ok,
    signal: (signal: SeatSignal): void => {
      if (hasExited) {
        return;
      }
      try {
        subprocess.kill(signal);
      } catch (error) {
        if (!isExpectedSignalRace(error)) {
          throw error;
        }
      }
    },
    onData: inbox.attach,
    exited,
    [Symbol.dispose]: (): void => {
      if (!isClosed) {
        isClosed = true;
        try {
          terminal.close();
        } catch (error) {
          if (!isExpectedPtyRace(error)) {
            throw error;
          }
        }
      }
    },
  };
}

/**
 * Starts `command`, which starts the program of `spec`, in this turn, so the launcher answers in the turn it has the
 * command. The scope's wrapper, if any, goes before it, as Linux's `systemd-run ... -- choom -n 300 --`. What the
 * scope's launch sets in the environment is already in `spec.env`.
 */
function spawnNow(spec: ProcessSpec, command: TerminalCommand): Result<SeatProcess, ProcessSpawnFailure> {
  const inbox = createInbox();
  let subprocess: Bun.Subprocess;
  try {
    subprocess = Bun.spawn({
      cmd: [...(spec.scope?.argvPrefix ?? []), ...command.argv],
      cwd: spec.cwd,
      env: { ...command.env },
      terminal: {
        cols: spec.size.cols,
        rows: spec.size.rows,
        name: SEAT_TERMINAL_NAME,
        data: (_terminal: Bun.Terminal, chunk: Uint8Array<ArrayBuffer>): void => inbox.receive(chunk),
      },
    });
  } catch (error) {
    return err({ kind: "launchFailed", reason: messageOf(error) });
  }
  const { terminal } = subprocess;
  if (terminal === undefined) {
    throw new Error(`Bun.spawn returned no terminal for pid ${subprocess.pid}`);
  }
  return ok(createSeatProcess({ subprocess, terminal, inbox }));
}

/**
 * The real `SeatLauncher`: one PTY per seat through `Bun.spawn({ terminal })`. Each chunk Bun reads
 * from the PTY reaches the seat's one listener as the same `Uint8Array`, never decoded and never
 * copied (docs/architecture.md). Bun has no read pause, so none is offered.
 *
 * The process runs with exactly the environment it is given, plus the terminfo defaults above. The
 * seat service disposes the `SeatProcess` once the seat settles, which closes the PTY. Each seat's program starts
 * through `execPipe` where there is one, and by itself where there is none.
 */
export function createBunTerminalAdapter(
  options: { readonly execPipe?: SeatExecPipe | undefined } = {},
): SeatLauncher {
  return {
    spawn: async (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const program: TerminalCommand = {
        argv: [spec.executable, ...spec.args],
        env: seatTerminalEnv(spec.env),
      };
      // An isolated workload runs as another identity, which need not reach the owner's pipe: it starts by itself.
      if (options.execPipe === undefined || spec.owner.isolation !== undefined) {
        return spawnNow(spec, program);
      }
      return spawnNow(spec, await options.execPipe.launch(program));
    },
  };
}
