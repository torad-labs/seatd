import type { SeatExit, SeatSignal } from "#features/seats/seat.types.ts";
import type {
  ProcessExit,
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
} from "#features/seats/seat-launcher.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/**
 * The terminfo name the PTY advertises, and the `TERM` and `COLORTERM` a seat's TUI reads to decide
 * its colour depth. A seat born on `xterm-color` paints in 16 colours even though the attach pipe
 * carries truecolor. They are defaults: a caller's own `TERM` or `COLORTERM` wins
 * (`pty/Lifecycle.kt:1221-1253`).
 */
const TERMINAL_NAME = "xterm-256color";
const DEFAULT_TERMINAL_ENV: readonly (readonly [string, string])[] = [
  ["TERM", TERMINAL_NAME],
  ["COLORTERM", "truecolor"],
];

/** The defaults first, so the entries after them win. */
function envOf(spec: ProcessSpec): Record<string, string> {
  return Object.fromEntries([...DEFAULT_TERMINAL_ENV, ...Object.entries(spec.env)]);
}

/**
 * The scope's wrapper, if any, goes before the executable, as Linux's `systemd-run ... -- choom -n 300 --`. What the
 * scope's launch sets in the environment is already in `spec.env`.
 */
function commandOf(spec: ProcessSpec): string[] {
  const wrapper = spec.scope?.argvPrefix ?? [];
  return [...wrapper, spec.executable, ...spec.args];
}

/** A process killed by a signal has no exit code. Bun names the signal, or gives its number when it has no name. */
function exitOf(subprocess: Bun.Subprocess): SeatExit {
  const { signalCode } = subprocess;
  if (signalCode === null) {
    return { code: subprocess.exitCode ?? undefined, signal: undefined };
  }
  if (typeof signalCode === "number") {
    return { code: undefined, signal: `SIG${signalCode}` };
  }
  return { code: undefined, signal: signalCode };
}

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

function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

function isExpectedPtyRace(error: unknown): boolean {
  const code = codeOf(error);
  if (code !== undefined && EXPECTED_PTY_RACE_CODES.has(code)) {
    return true;
  }
  const message = reasonOf(error).toLowerCase();
  return message.includes("closed") || message.includes("exited");
}

function isExpectedSignalRace(error: unknown): boolean {
  const code = codeOf(error);
  return code === "ESRCH" || code === "EPERM" || reasonOf(error).toLowerCase().includes("exited");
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
    return exitOf(subprocess);
  });
  return {
    pid: subprocess.pid,
    // A real terminal takes the caller's keys and the screen's replies alike: both are bytes on the PTY.
    write: (bytes: Uint8Array): void => {
      if (isClosed || hasExited) {
        return;
      }
      try {
        terminal.write(bytes);
      } catch (error) {
        if (!isExpectedPtyRace(error)) {
          throw error;
        }
      }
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
    stopExact: async (): Promise<boolean> => {
      if (hasExited || subprocess.exitCode !== null || subprocess.signalCode !== null) {
        return false;
      }
      try {
        subprocess.kill("SIGKILL");
      } catch (error) {
        if (!isExpectedSignalRace(error)) {
          throw error;
        }
        return false;
      }
      const { signal } = await exited;
      return signal === "SIGKILL" || signal === "SIG9";
    },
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

function reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

/** Starts the process in this turn, so the launcher answers in the same turn it is asked. */
function spawnNow(spec: ProcessSpec): Result<SeatProcess, ProcessSpawnFailure> {
  const inbox = createInbox();
  let subprocess: Bun.Subprocess;
  try {
    subprocess = Bun.spawn({
      cmd: commandOf(spec),
      cwd: spec.cwd,
      env: envOf(spec),
      terminal: {
        cols: spec.size.cols,
        rows: spec.size.rows,
        name: TERMINAL_NAME,
        data: (_terminal: Bun.Terminal, chunk: Uint8Array<ArrayBuffer>): void => inbox.receive(chunk),
      },
    });
  } catch (error) {
    return err({ kind: "launchFailed", reason: reasonOf(error) });
  }
  const { terminal } = subprocess;
  if (terminal === undefined) {
    try {
      subprocess.kill("SIGKILL");
    } catch (killError) {
      return err({
        kind: "launchFailed",
        reason: `Bun.spawn returned no terminal for pid ${subprocess.pid} (cleanup kill failed: ${reasonOf(killError)})`,
      });
    }
    return err({
      kind: "launchFailed",
      reason: `Bun.spawn returned no terminal for pid ${subprocess.pid}`,
    });
  }
  return ok(createSeatProcess({ subprocess, terminal, inbox }));
}

/**
 * The real `SeatLauncher`: one PTY per seat through `Bun.spawn({ terminal })`. Each chunk Bun reads
 * from the PTY reaches the seat's one listener as the same `Uint8Array`, never decoded and never
 * copied (10-hot-path-and-performance.md). Bun has no read pause, so none is offered.
 *
 * The process runs with exactly the environment it is given, plus the terminfo defaults above. The
 * seat service disposes the `SeatProcess` once the seat settles, which closes the PTY.
 */
export function createBunTerminalAdapter(): SeatLauncher {
  return {
    spawn: (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> =>
      Promise.resolve(spawnNow(spec)),
  };
}
