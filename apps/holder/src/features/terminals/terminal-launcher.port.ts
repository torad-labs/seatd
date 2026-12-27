import type { Result } from "#kernel/result.ts";
import type {
  GridSize,
  TerminalExit,
  TerminalRefusal,
  TerminalSignal,
  TerminalSpec,
} from "./terminal.types.ts";
import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

/** Where a launched terminal's output goes. Both are called on later turns, never inside `launch`. */
export interface TerminalOutput {
  /** Rechecked immediately before an asynchronous launch allocates its process. */
  canLaunch?(): boolean;
  /** One chunk the terminal read, as read. It is never copied, and its reader never changes it. */
  chunkRead(chunk: Uint8Array): void;
  /** The pseudo-terminal reached its end: every process that held it open has closed it, or it was closed. */
  outputEnded(): void;
}

/** A process running on a pseudo-terminal the holder holds open. */
export interface LaunchedTerminal {
  readonly pid: number;
  observeInput?(startIdentity: string): Promise<TerminalWaitObservation>;
  /** Bytes for the terminal, as a keyboard would send them. */
  write(bytes: Uint8Array): void;
  resize(size: GridSize): void;
  signal(signal: TerminalSignal): void;
  /**
   * Kills the very process this terminal started, through the handle that started it, and never through its pid, which
   * another process may hold by now. Ok only when the process was seen to end by SIGKILL after the request: a kill that returns
   * nothing, as Bun's does, proves nothing. Otherwise the refusal says why: it had ended, the system refused the kill,
   * or no end was seen. Absent when the launcher cannot kill by handle.
   */
  stopExact?(): Promise<Result<void, TerminalRefusal>>;
  /** Closes the pseudo-terminal, which hangs it up: its process gets SIGHUP, as from a real terminal's close. */
  close(): void;
  /** Settles once the process has ended. Never rejects. */
  readonly exited: Promise<TerminalExit>;
}

/** Why nothing was started, as the system said it: a missing program or working folder, say. */
export interface LaunchFailure {
  readonly reason: string;
}

/**
 * Starts processes on pseudo-terminals. Implemented once over `Bun.spawn({ terminal })` by the bun-terminal
 * adapter, and in memory beside this port for the tests.
 */
export interface TerminalLauncher {
  launch(
    spec: TerminalSpec,
    output: TerminalOutput,
  ): Result<LaunchedTerminal, LaunchFailure> | Promise<Result<LaunchedTerminal, LaunchFailure>>;
}
