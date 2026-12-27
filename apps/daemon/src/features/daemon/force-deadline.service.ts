import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

/**
 * The daemon's one force deadline: armed once (at the drain, or at the exit when no drain began), left armed through
 * what follows the run, and answering whether it has passed. A second arm while it is armed, or after it passed, arms
 * nothing, so the daemon never has two.
 */
export interface ForceDeadline {
  arm(deadlineMs: number): void;
  /** Clears it, for a process that goes on after the daemon, as a test's does. */
  disarm(): void;
  isPassed(): boolean;
  /** Settles when the deadline passes. */
  readonly passed: Promise<void>;
}

export function createForceDeadline(
  deps: { readonly clock: Clock; readonly logger: Logger },
  onPassed: () => void,
): ForceDeadline {
  const passed = Promise.withResolvers<void>();
  let timer: TimerId | undefined;
  let hasPassed = false;
  return {
    passed: passed.promise,
    isPassed: (): boolean => hasPassed,
    arm(deadlineMs: number): void {
      if (timer !== undefined || hasPassed) {
        return;
      }
      timer = deps.clock.setTimer(deadlineMs, () => {
        timer = undefined;
        hasPassed = true;
        deps.logger.warn("shutdown deadline passed, exiting", { deadlineMs });
        passed.resolve();
        onPassed();
      });
    },
    disarm(): void {
      if (timer !== undefined) {
        deps.clock.clearTimer(timer);
        timer = undefined;
      }
    },
  };
}
