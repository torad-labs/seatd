import type { Clock } from "@seatd/host/clock.port";
import { killProcessExactly } from "@seatd/host/exact-stop";
import type { Logger } from "@seatd/host/logger.port";
import type {
  GridSize,
  TerminalExit,
  TerminalRefusal,
  TerminalSignal,
  TerminalSpec,
} from "#features/terminals/terminal.types.ts";
import type {
  LaunchBracket,
  TerminalEvidence,
  TerminalWatch,
} from "#features/terminals/terminal-evidence.port.ts";
import type {
  LaunchedTerminal,
  LaunchFailure,
  TerminalLauncher,
  TerminalOutput,
} from "#features/terminals/terminal-launcher.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/*
 * The real `TerminalLauncher`: one pseudo-terminal per process through `Bun.spawn({ terminal })`. The process gets
 * exactly the argv, working folder, environment, size and terminal name it is given: the holder adds nothing, since
 * every decision about a seat's environment is the feature daemon's (doc 20 section 2). Each chunk Bun reads goes
 * on as the same `Uint8Array`, never decoded or copied. Bun reports the pseudo-terminal's end, its EOF or read
 * error, apart from the process's exit, and the table waits for both before it reports the exit. An exact stop kills
 * through the subprocess handle and says delivered only once it has seen the process end by SIGKILL after the request. What the holder can
 * prove about a terminal's input is the evidence it is given (terminal-evidence.port.ts); given none, it proves nothing.
 */

/** A process killed by a signal has no exit code. Bun names the signal, or gives its number when it has no name. */
function _exitOf(subprocess: Bun.Subprocess): TerminalExit {
  const { signalCode } = subprocess;
  if (signalCode === null) {
    return { code: subprocess.exitCode ?? undefined, signal: undefined };
  }
  if (typeof signalCode === "number") {
    return { code: undefined, signal: `SIG${signalCode}` };
  }
  return { code: undefined, signal: signalCode };
}

function _reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function _closeMaster(terminal: Bun.Terminal, pid: number, logger: Logger | undefined): void {
  if (terminal.closed) {
    return;
  }
  try {
    terminal.close();
  } catch (error: unknown) {
    logger?.warn("closing a terminal failed", { pid, reason: _reasonOf(error) });
  }
}

function _killSubprocess(
  subprocess: Bun.Subprocess,
  signal: TerminalSignal,
  logger: Logger | undefined,
): void {
  try {
    subprocess.kill(signal);
  } catch (error: unknown) {
    logger?.warn("signaling a terminal process failed", {
      pid: subprocess.pid,
      signal,
      reason: _reasonOf(error),
    });
  }
}

function _invalidateWatch(watch: TerminalWatch | undefined, pid: number, logger: Logger | undefined): void {
  if (watch === undefined) {
    return;
  }
  try {
    watch.invalidate();
  } catch (error: unknown) {
    logger?.warn("invalidating a terminal watch failed", { pid, reason: _reasonOf(error) });
  }
}

function _launchedOf(
  subprocess: Bun.Subprocess,
  terminal: Bun.Terminal,
  options: {
    readonly watch: TerminalWatch | undefined;
    readonly logger: Logger | undefined;
    readonly clock: Clock;
  },
): LaunchedTerminal {
  const { watch, logger, clock } = options;
  const launched: LaunchedTerminal = {
    pid: subprocess.pid,
    write: (bytes: Uint8Array): void => {
      watch?.invalidate();
      terminal.write(bytes);
    },
    resize: (size: GridSize): void => {
      watch?.invalidate();
      terminal.resize(size.cols, size.rows);
    },
    signal: (signal: TerminalSignal): void => {
      _invalidateWatch(watch, subprocess.pid, logger);
      _killSubprocess(subprocess, signal, logger);
    },
    stopExact: (): Promise<Result<void, TerminalRefusal>> => {
      _invalidateWatch(watch, subprocess.pid, logger);
      return killProcessExactly(subprocess, { clock, logger });
    },
    // The master's close hangs the terminal up, and the kernel sends its session SIGHUP. With evidence it closes in the
    // evidence's turn, so the descriptor and pty index it frees never go to a launch the evidence is bracketing.
    close: (): void => {
      if (watch === undefined) {
        _closeMaster(terminal, subprocess.pid, logger);
        return;
      }
      _invalidateWatch(watch, subprocess.pid, logger);
      void watch
        .close((): void => _closeMaster(terminal, subprocess.pid, logger))
        .catch((error: unknown): void => {
          logger?.warn("closing a terminal watch failed", { pid: subprocess.pid, reason: _reasonOf(error) });
        });
    },
    exited: subprocess.exited.then((): TerminalExit => {
      _invalidateWatch(watch, subprocess.pid, logger);
      return _exitOf(subprocess);
    }),
  };
  if (watch === undefined) {
    return launched;
  }
  return { ...launched, observeInput: watch.observe };
}

function _launch(
  spec: TerminalSpec,
  output: TerminalOutput,
  options: {
    readonly bracket: LaunchBracket | undefined;
    readonly logger: Logger | undefined;
    readonly clock: Clock;
  },
): Result<LaunchedTerminal, LaunchFailure> {
  const { bracket, logger, clock } = options;
  let subprocess: Bun.Subprocess;
  let watch: TerminalWatch | undefined;
  try {
    subprocess = Bun.spawn({
      cmd: [...spec.argv],
      cwd: spec.cwd,
      env: { ...spec.env },
      terminal: {
        cols: spec.size.cols,
        rows: spec.size.rows,
        name: spec.terminalName,
        data: (_terminal: Bun.Terminal, chunk: Uint8Array<ArrayBuffer>): void => {
          watch?.invalidate();
          output.chunkRead(chunk);
        },
        exit: (): void => output.outputEnded(),
      },
    });
  } catch (error) {
    bracket?.abandoned();
    // The system's own words name no folder when the working folder is the missing part, so both are said.
    return err({ reason: `nothing was started for ${spec.argv[0]} in ${spec.cwd}: ${_reasonOf(error)}` });
  }
  const { terminal } = subprocess;
  if (terminal === undefined) {
    bracket?.abandoned();
    _killSubprocess(subprocess, "SIGKILL", logger);
    return err({
      reason: `Bun started ${spec.argv[0]} as pid ${subprocess.pid} with no terminal, and it was killed`,
    });
  }
  watch = bracket?.launched({
    pid: subprocess.pid,
    isLive: (): boolean => !terminal.closed && subprocess.exitCode === null && subprocess.signalCode === null,
  });
  return ok(_launchedOf(subprocess, terminal, { watch, logger, clock }));
}

/**
 * The launcher, with the terminal evidence this host has, or none. Each launch with evidence is bracketed by it,
 * and its terminal answers `observeInput` from it; a launch with none is never held back and answers nothing.
 */
export function createBunTerminalLauncher(options: {
  readonly evidence: TerminalEvidence | undefined;
  /** Bounds how long an exact stop waits to see its process end. */
  readonly clock: Clock;
  readonly logger?: Logger | undefined;
}): TerminalLauncher {
  const { evidence, clock, logger } = options;
  return {
    launch: async (
      spec: TerminalSpec,
      output: TerminalOutput,
    ): Promise<Result<LaunchedTerminal, LaunchFailure>> => {
      const bracket = await evidence?.begin();
      if (output.canLaunch?.() === false) {
        bracket?.abandoned();
        return err({ reason: "the holder is stopping and starts nothing" });
      }
      return _launch(spec, output, { bracket, logger, clock });
    },
  };
}
