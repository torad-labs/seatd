import { err, ok, type Result } from "#kernel/result.ts";
import type { GridSize, TerminalExit, TerminalSignal, TerminalSpec } from "./terminal.types.ts";
import type {
  LaunchedTerminal,
  LaunchFailure,
  TerminalLauncher,
  TerminalOutput,
} from "./terminal-launcher.port.ts";

/*
 * A launcher in memory, for the tests: each terminal is a process the test drives. It writes when the test says,
 * ends when the test says, and behaves as a real terminal does when it is closed or killed: a close ends its
 * output and hangs the process up, and SIGKILL ends it.
 */

const FIRST_PID = 7000;
const textEncoder = new TextEncoder();

interface MemoryTerminalState extends Omit<MemoryTerminal, "isClosed" | "isEnded"> {
  isClosed: boolean;
  isEnded: boolean;
}

interface MemoryProcess {
  readonly terminal: MemoryTerminal;
  readonly launched: LaunchedTerminal;
}

function _createProcess(
  spec: TerminalSpec,
  output: TerminalOutput,
  options: { readonly pid: number; readonly isHangupIgnored: boolean },
): MemoryProcess {
  let settleExit: (exit: TerminalExit) => void = (): void => undefined;
  const exited = new Promise<TerminalExit>((settle: (exit: TerminalExit) => void): void => {
    settleExit = settle;
  });
  const terminal: MemoryTerminalState = {
    pid: options.pid,
    spec,
    written: [],
    sizes: [],
    signals: [],
    isClosed: false,
    isEnded: false,
    emit: (chunk: Uint8Array | string): void => {
      let bytes = chunk;
      if (typeof bytes === "string") {
        bytes = textEncoder.encode(bytes);
      }
      output.chunkRead(bytes);
    },
    endOutput: (): void => output.outputEnded(),
    exit: (exit: TerminalExit): void => {
      if (!terminal.isEnded) {
        terminal.isEnded = true;
        settleExit(exit);
      }
    },
  };
  const launched: LaunchedTerminal = {
    pid: options.pid,
    write: (bytes: Uint8Array): void => {
      terminal.written.push(bytes);
    },
    resize: (size: GridSize): void => {
      terminal.sizes.push(size);
    },
    signal: (signal: TerminalSignal): void => {
      terminal.signals.push(signal);
      if (signal === "SIGKILL") {
        terminal.exit({ code: undefined, signal });
      }
    },
    close: (): void => {
      terminal.isClosed = true;
      output.outputEnded();
      if (!options.isHangupIgnored) {
        terminal.exit({ code: undefined, signal: "SIGHUP" });
      }
    },
    exited,
  };
  return { terminal, launched };
}

/** One process on a memory terminal, and everything the holder did to it. */
export interface MemoryTerminal {
  readonly pid: number;
  readonly spec: TerminalSpec;
  /** What the holder wrote to it, in order. */
  readonly written: Uint8Array[];
  readonly sizes: GridSize[];
  readonly signals: TerminalSignal[];
  readonly isClosed: boolean;
  readonly isEnded: boolean;
  /** The process writes: the holder reads one chunk. */
  emit(chunk: Uint8Array | string): void;
  /** Every process holding the terminal has closed it. */
  endOutput(): void;
  /** The process ends. Its output does not end with it: a test calls `endOutput` for that. */
  exit(exit: TerminalExit): void;
}

export interface MemoryTerminalLauncher extends TerminalLauncher {
  /** Every terminal launched, oldest first. */
  readonly launched: readonly MemoryTerminal[];
  /** The next launch fails with this reason. */
  refuseNext(reason: string): void;
}

export interface MemoryLauncherOptions {
  /** Processes that ignore the hangup a close sends, and end only on SIGKILL. Default false. */
  readonly isHangupIgnored?: boolean;
}

export function createMemoryTerminalLauncher(options: MemoryLauncherOptions = {}): MemoryTerminalLauncher {
  const launched: MemoryTerminal[] = [];
  let refusal: string | undefined;
  return {
    launched,
    refuseNext: (reason: string): void => {
      refusal = reason;
    },
    launch: (spec: TerminalSpec, output: TerminalOutput): Result<LaunchedTerminal, LaunchFailure> => {
      if (refusal !== undefined) {
        const reason = refusal;
        refusal = undefined;
        return err({ reason });
      }
      const started = _createProcess(spec, output, {
        pid: FIRST_PID + launched.length,
        isHangupIgnored: options.isHangupIgnored ?? false,
      });
      launched.push(started.terminal);
      return ok(started.launched);
    },
  };
}
