import { samePipeTarget } from "#kernel/pipe-target.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { AskWaiters } from "./seat-pipe-ask.service.ts";
import type { PipeInputsDeps, PipeNotTaken, PipeRunning, SentLineOptions } from "./seat-pipe-input.types.ts";

/* Which process a line sent to a pipe seat may be offered to now, and what it waits for when none can take it. */

interface RecipientLanes {
  readonly runningOf: PipeInputsDeps["runningOf"];
  readonly waiters: Pick<AskWaiters, "livenessRefusal" | "isTargetPending" | "targetOf">;
  /** How long a launcher that has stopped asking still counts as there. */
  readonly goneAfterMs: number;
  /** Whether another line is in the seat's one slot. */
  hasLine(seat: SeatName): boolean;
}

/** The process a line may be offered to now, or why it goes to none. */
function recipientOf(
  lanes: RecipientLanes,
  seat: SeatName,
  sent: SentLineOptions,
): Result<PipeRunning, PipeNotTaken> {
  const running = lanes.runningOf(seat);
  if (running === undefined) {
    return err({ kind: "notTaken", reason: "the seat runs no process" });
  }
  // The line is its session's by the session it was sent to, never by when: no clock reading decides it.
  if (sent.session !== running.session) {
    return err({
      kind: "notTaken",
      reason:
        "the turn was sent to another session of the seat, or while none ran, so it is not this session's",
    });
  }
  if (lanes.hasLine(seat)) {
    return err({
      kind: "notTaken",
      reason: "another line for the seat waits for its launcher",
      wait: "launcher-busy",
    });
  }
  const silence = lanes.waiters.livenessRefusal(seat, {
    token: running.token,
    goneAfterMs: lanes.goneAfterMs,
  });
  if (silence !== undefined) {
    return err({ kind: "notTaken", reason: silence.reason, wait: silence.failureKind });
  }
  if (lanes.waiters.isTargetPending(seat, running.token)) {
    return err({ kind: "notTaken", reason: "the seat's program is being replaced", wait: "launcher-busy" });
  }
  if (
    sent.target !== undefined &&
    !samePipeTarget(lanes.waiters.targetOf(seat, running.token), sent.target)
  ) {
    return err({ kind: "notTaken", reason: "the original pipe program was replaced" });
  }
  return ok(running);
}

export type { RecipientLanes };
export { recipientOf };
