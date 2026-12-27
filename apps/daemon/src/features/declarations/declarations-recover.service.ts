import type { SeatName } from "#kernel/seat-name.ts";
import type { DeclarationRead } from "./declaration.types.ts";
import { sendWake, startDeclared } from "./declarations-admission.service.ts";
import { startFailureReason } from "./declarations-failure.service.ts";
import { freshLaunchFrom } from "./declarations-launch.service.ts";
import type { DeclarationsState } from "./declarations-state.service.ts";
import type { RecoveredSeat, RecoverResult } from "./declarations-verbs.types.ts";

/** What recovering one listed row came to: skipped, recovered, or failed for its own seat. */
type RecoverStep =
  | { readonly kind: "skipped" }
  | { readonly kind: "recovered"; readonly recovered: RecoveredSeat }
  | { readonly kind: "failed"; readonly seat: SeatName; readonly reason: string };

/** How long recover waits for the seats that are still ending, all of them together (§2.5). */
const RECOVER_DEADLINE_MS = 10_000;

const SKIPPED: RecoverStep = { kind: "skipped" };

/** The seat a read row, whole or damaged, belongs to. */
function seatOfRead(read: DeclarationRead): SeatName {
  if (read.ok) {
    return read.value.seat;
  }
  return read.error.seat;
}

/**
 * Recovers one listed row. The row is read again just before its seat starts, and again once a seat that is still
 * ending has ended, because those waits are awaited and another connection may undeclare
 * or re-declare a row meanwhile: a row removed by then is skipped, and a changed one starts as it now stands.
 */
async function recoverRow(
  state: DeclarationsState,
  listed: DeclarationRead,
  deadline: number,
): Promise<RecoverStep> {
  const read = state.repository.get(seatOfRead(listed));
  if (read === undefined) {
    return SKIPPED;
  }
  const seat = seatOfRead(read);
  if (state.seats.isAlive(seat)) {
    return SKIPPED;
  }
  // A damaged row fails for its own seat only: the rest are still recovered (§2.5).
  if (!read.ok) {
    return { kind: "failed", seat, reason: `declaration is corrupt: ${read.error.reason}` };
  }
  // Recover spawns fresh from the row, never resume, and wakes the seat as start does, as what
  // it was started as (§2.5). A local row with no loopback endpoint is a failed entry, and a
  // row undeclared while its seat waits to be admitted is skipped as one removed before.
  const ended = await state.seats.untilEnded(seat, { deadline });
  if (!ended.ok) {
    return { kind: "failed", seat, reason: startFailureReason(ended.error) };
  }
  const result = await startDeclared(state, seat, { launchFrom: freshLaunchFrom(state) });
  if (result.ok) {
    const isWakeSent = sendWake(state, { seat, provider: result.value.declaration.provider });
    const { warnings } = result.value;
    // A row warned of nothing keeps the reply as earlier daemons sent it.
    if (warnings.length === 0) {
      return { kind: "recovered", recovered: { seat, pid: result.value.outcome.pid, isWakeSent } };
    }
    return { kind: "recovered", recovered: { seat, pid: result.value.outcome.pid, isWakeSent, warnings } };
  }
  if (result.error.kind === "undeclared") {
    return SKIPPED;
  }
  return { kind: "failed", seat, reason: startFailureReason(result.error) };
}

export async function recover(state: DeclarationsState): Promise<RecoverResult> {
  const recovered: RecoveredSeat[] = [];
  const failed: { seat: SeatName; reason: string }[] = [];
  // One deadline for the whole verb: the scopes of exited seats settle while earlier seats start,
  // so waiting on them one by one would add a wait per seat.
  const deadline = state.clock.monotonicMs() + RECOVER_DEADLINE_MS;

  // The listing names the seats, and each is recovered one after another: a seat is admitted before the next
  // is read.
  for (const listed of state.repository.list()) {
    const step = await recoverRow(state, listed, deadline);
    if (step.kind === "recovered") {
      recovered.push(step.recovered);
    } else if (step.kind === "failed") {
      failed.push({ seat: step.seat, reason: step.reason });
    }
  }

  return { recovered, failed };
}
