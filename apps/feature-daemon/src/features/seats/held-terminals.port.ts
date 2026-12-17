import type { ProcessSignals } from "@seatd/host/process-signals.port";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { TerminalHolder } from "./terminal-holder.port.ts";

/*
 * What the seat processes the terminal holder keeps are driven with (20-terminal-holder.md section 6): the holder, the
 * host's answers about its process, and how long a lost connection is retried.
 */

/** How long a lost connection is retried before every seat ends, and how often it is tried meanwhile and after. */
export interface HoldingLimits {
  readonly reconnectWindowMs: number;
  readonly retryMs: number;
  readonly backgroundRetryMs: number;
}

export interface HeldTerminalsDeps {
  readonly holder: TerminalHolder;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly limits: HoldingLimits;
  /**
   * The life of the holder's pid, read when the holder answers and again past the reconnect window: seats end only
   * once the host says no process has the pid, so every holding must be given it.
   */
  readonly processes: Pick<ProcessSignals, "lifeOf">;
}
