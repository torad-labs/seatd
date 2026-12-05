import type { TerminalRefusal } from "#features/terminals/terminal.types.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";

/*
 * The kill behind an exact stop (the holder's `stopExact`): SIGKILL, sent to the process through the handle that
 * started it, and trusted only once its end is seen. Bun's `kill` returns nothing, and it returns the same nothing
 * when the pid was not there (ESRCH is swallowed) or the process is no longer watched (the pid may be another
 * process's, so nothing is sent), so a `kill` that did not throw proves nothing was delivered. What proves it is the
 * process ending by SIGKILL within a short wait. Every other case is a refusal that says why, so no caller reads a
 * kill that may not have landed as a stop.
 */

const OBSERVE_MS = 2000;
const SIGKILL_NUMBER = 9;

function _reasonOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function _hasEnded(target: KillableProcess): boolean {
  return target.exitCode !== null || target.signalCode !== null;
}

function _isSigkill(signalCode: string | number | null): boolean {
  return signalCode === "SIGKILL" || signalCode === SIGKILL_NUMBER;
}

/** Settles true once the process is seen to end, false when the wait is over first, and fails as `exited` does. */
function _endSeen(target: KillableProcess, clock: Clock): Promise<boolean> {
  return new Promise<boolean>((settle: (isSeen: boolean) => void, fail: (reason: unknown) => void): void => {
    const timer = clock.setTimer(OBSERVE_MS, (): void => settle(false));
    target.exited.then(
      (): void => {
        clock.clearTimer(timer);
        settle(true);
      },
      (error: unknown): void => {
        clock.clearTimer(timer);
        fail(error);
      },
    );
  });
}

/** How long a process has to be seen to end after SIGKILL. A killed process ends at once unless the kernel holds it. */
export const EXACT_STOP_OBSERVE_MS: number = OBSERVE_MS;

/** What an exact kill reads and uses of a launched process: Bun's subprocess has all of it. */
export interface KillableProcess {
  readonly pid: number;
  /** The exit code once the process has exited, else null. */
  readonly exitCode: number | null;
  /** The signal that ended the process, else null. */
  readonly signalCode: string | number | null;
  /** Settles once the process has ended and `exitCode` and `signalCode` say how. */
  readonly exited: Promise<unknown>;
  kill(signal: "SIGKILL"): void;
}

export interface ExactKillOptions {
  readonly clock: Clock;
  readonly logger: Logger | undefined;
}

/**
 * Sends SIGKILL to the process through its handle and is ok only once the process is seen to end by it, within
 * `EXACT_STOP_OBSERVE_MS`.
 */
export async function killProcessExactly(
  target: KillableProcess,
  options: ExactKillOptions,
): Promise<Result<void, TerminalRefusal>> {
  const { clock, logger } = options;
  if (_hasEnded(target)) {
    return err({ reason: "the process has already ended" });
  }
  try {
    target.kill("SIGKILL");
  } catch (error: unknown) {
    const reason = _reasonOf(error);
    logger?.warn("an exact stop could not kill the terminal process", { pid: target.pid, reason });
    return err({ reason: `the kill failed: ${reason}` });
  }
  let isEndSeen: boolean;
  try {
    isEndSeen = await _endSeen(target, clock);
  } catch (error: unknown) {
    const reason = _reasonOf(error);
    logger?.warn("an exact stop could not see the terminal process end", { pid: target.pid, reason });
    return err({ reason: `the process's end could not be read: ${reason}` });
  }
  if (!isEndSeen) {
    return err({
      reason: `the process was sent SIGKILL and was not seen to end within ${OBSERVE_MS} ms`,
    });
  }
  if (!_isSigkill(target.signalCode)) {
    return err({ reason: "the process ended, but not by this SIGKILL: it had ended on its own" });
  }
  return ok();
}
