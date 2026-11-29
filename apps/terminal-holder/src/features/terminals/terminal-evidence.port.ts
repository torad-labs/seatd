import type { TerminalWaitObservation } from "./terminal-wait.port.ts";

/*
 * What a host lets the holder prove about a terminal it holds, beyond carrying its bytes (.dev/plans/macos-support,
 * milestone 06). The launcher starts a process on a terminal the same way everywhere; the evidence is given to it
 * where the host has some, and where it has none the holder proves nothing and advertises nothing. Its suite is
 * terminal-evidence.contract.ts.
 */

/** The process a launch made, as the evidence may look at it. */
export interface LaunchedProcess {
  readonly pid: number;
  /** False once the process has ended or its terminal was closed. */
  isLive(): boolean;
}

/** What the evidence watches of one launched terminal, for as long as the holder holds it. */
export interface TerminalWatch {
  /** One bounded observation. True is proof that the leader waits for input on this terminal; false is nothing. */
  observe(startIdentity: string): Promise<TerminalWaitObservation>;
  /** Bytes written or read, a resize, a signal or the exit: an observation in flight answers not waiting. */
  invalidate(): void;
  /**
   * Closes the launched terminal with `closeTerminal`, in a turn the evidence chooses, and settles once it is closed.
   * Linux's waits for the launch it is bracketing: the close frees a master descriptor and a pty index, which that
   * launch would otherwise take, adding no new terminal to its bracket, so it is never proven.
   */
  close(closeTerminal: () => void): Promise<void>;
}

/** One launch, bracketed: the evidence saw the host before it, and is told what it made. */
export interface LaunchBracket {
  /** The launch made this process on a new terminal. */
  launched(process: LaunchedProcess): TerminalWatch;
  /** The launch made nothing. */
  abandoned(): void;
}

export interface TerminalEvidence {
  /** The holder-protocol capabilities this evidence supports. The holder advertises these and no others. */
  readonly capabilities: readonly string[];
  /**
   * Called just before a launch makes its terminal. It may hold a launch until the one before it is bracketed, so
   * that the launches it brackets make their terminals one at a time.
   */
  begin(): Promise<LaunchBracket>;
}
