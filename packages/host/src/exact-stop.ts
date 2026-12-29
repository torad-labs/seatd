import { err, ok, type Result } from "./result.ts";
import { messageOf } from "./thrown-error.ts";

const SIGKILL_NUMBER = 9;

function _hasEnded(target: KillableProcess): boolean {
  return target.exitCode !== null || target.signalCode !== null;
}

function _isSigkill(signalCode: string | number | null): boolean {
  return signalCode === "SIGKILL" || signalCode === SIGKILL_NUMBER;
}

/** Settles true once the process is seen to end, false when the wait is over first, and fails as `exited` does. */
function _endSeen<T>(target: KillableProcess, clock: ObservationClock<T>): Promise<boolean> {
  return new Promise<boolean>((settle: (isSeen: boolean) => void, fail: (reason: unknown) => void): void => {
    const timer = clock.setTimer(EXACT_STOP_OBSERVE_MS, (): void => settle(false));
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

/** Both Bun PTY launchers observe the same process handle for this long after requesting SIGKILL. */
const EXACT_STOP_OBSERVE_MS = 2000;

/** What an exact kill reads and uses of a launched process: Bun's subprocess has all of it. */
interface KillableProcess {
  readonly pid: number;
  /** The exit code once the process has exited, else null. */
  readonly exitCode: number | null;
  /** The signal that ended the process, else null. */
  readonly signalCode: string | number | null;
  /** Settles once the process has ended and `exitCode` and `signalCode` say how. */
  readonly exited: Promise<unknown>;
  kill(signal: "SIGKILL"): void;
}

interface ObservationClock<T> {
  setTimer(ms: number, run: () => void): T;
  clearTimer(id: T): void;
}

interface ExactKillOptions<T> {
  readonly clock: ObservationClock<T>;
  readonly logger?: { warn(message: string, fields: Readonly<Record<string, unknown>>): void } | undefined;
}

/**
 * Requests SIGKILL through the captured handle. Success means SIGKILL exit was observed within the deadline,
 * not that this caller was the only one to send it. A void-returning kill alone proves neither.
 */
export async function killProcessExactly<T>(
  target: KillableProcess,
  options: ExactKillOptions<T>,
): Promise<Result<void, { readonly reason: string }>> {
  const { clock, logger } = options;
  if (_hasEnded(target)) {
    return err({ reason: "the process has already ended" });
  }
  try {
    target.kill("SIGKILL");
  } catch (error: unknown) {
    const reason = messageOf(error);
    logger?.warn("an exact stop could not kill the terminal process", { pid: target.pid, reason });
    return err({ reason: `the kill failed: ${reason}` });
  }
  let isEndSeen: boolean;
  try {
    isEndSeen = await _endSeen(target, clock);
  } catch (error: unknown) {
    const reason = messageOf(error);
    logger?.warn("an exact stop could not see the terminal process end", { pid: target.pid, reason });
    return err({ reason: `the process's end could not be read: ${reason}` });
  }
  if (!isEndSeen) {
    return err({
      reason: `SIGKILL was requested; the process was not seen to end within ${EXACT_STOP_OBSERVE_MS} ms`,
    });
  }
  if (!_isSigkill(target.signalCode)) {
    return err({ reason: "the observed exit was not SIGKILL" });
  }
  return ok();
}

/** A process killed by a signal has no exit code. Bun names the signal, or gives its number when it has no name. */
export function processExitOf(target: Pick<KillableProcess, "exitCode" | "signalCode">): {
  readonly code: number | undefined;
  readonly signal: string | undefined;
} {
  const { exitCode, signalCode } = target;
  if (signalCode === null) {
    return { code: exitCode ?? undefined, signal: undefined };
  }
  if (typeof signalCode === "number") {
    return { code: undefined, signal: `SIG${signalCode}` };
  }
  return { code: undefined, signal: signalCode };
}

export { EXACT_STOP_OBSERVE_MS, type KillableProcess };
