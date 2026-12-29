import type { SeatName } from "#kernel/seat-name.ts";
import { transitionDelivery } from "./delivery.machine.ts";
import type { DeliveryCheck, StoredDelivery } from "./delivery.types.ts";
import { watchReceipt } from "./delivery-wakes.service.ts";
import { advance } from "./messaging-outbox.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";
import {
  type Baseline,
  baselineChanges,
  lookAtTranscript,
  type TranscriptLook,
} from "./messaging-transcript.service.ts";

/** What a confirmation look is judged against: when the row's window ends, the time now, and what the look adopted. */
interface LookContext {
  readonly deadline: number;
  readonly now: number;
  readonly adopted: Baseline | undefined;
  /** Where a failure the look must report goes: the cycle's. */
  readonly failures: unknown[];
}

type CountedLook = Extract<TranscriptLook, { readonly kind: "counted" }>;

/** When an actuated row's confirm window ends; undefined for a row that is not waiting on its transcript. */
function deadlineOf(state: MessagingState, stored: StoredDelivery): number | undefined {
  if (stored.delivery === "channel" && stored.state === "unverifiable" && stored.actuatedAt !== undefined) {
    return Number.POSITIVE_INFINITY;
  }
  if (stored.state !== "actuated" || stored.actuatedAt === undefined) {
    return undefined;
  }
  return stored.actuatedAt + state.pasteConfirmWindowMs;
}

/**
 * Writes what a look found when it changes the row (docs/cli-reference.md): a reason other than the one
 * the row carries, or the baseline the look took. A row whose reason and baseline stand is not written again.
 */
function record(
  state: MessagingState,
  delivery: StoredDelivery,
  lastCheck: DeliveryCheck,
  adopted: Baseline | undefined,
): StoredDelivery {
  if (delivery.lastCheck === lastCheck && adopted === undefined) {
    return delivery;
  }
  const next: StoredDelivery = {
    ...delivery,
    ...baselineChanges(adopted),
    lastCheck,
    updatedAt: state.clock.now(),
  };
  state.repository.update(next);
  if (adopted !== undefined) {
    state.baselinePaths.set(next.messageId, adopted.path);
  }
  return next;
}

/** A look that did not confirm: the row records why while its window is open, and settles unverifiable once it ends. */
function leave(
  state: MessagingState,
  delivery: StoredDelivery,
  lastCheck: DeliveryCheck,
  context: LookContext,
): StoredDelivery {
  if (context.now < context.deadline) {
    return record(state, delivery, lastCheck, context.adopted);
  }
  return advance(state, delivery, {
    to: transitionDelivery({ kind: "actuated" }, { kind: "confirmExpired" }),
    changes: { ...baselineChanges(context.adopted), lastCheck, updatedAt: context.now },
  });
}

/** The smallest occurrence past the prior ones that no confirmed row holds; undefined when there is none. */
function freeOrdinal(taken: ReadonlySet<number>, prior: number, total: number): number | undefined {
  let ordinal = prior + 1;
  while (ordinal <= total && taken.has(ordinal)) {
    ordinal += 1;
  }
  if (ordinal > total) {
    return undefined;
  }
  return ordinal;
}

/** A look that found more matches than the baseline held: the row confirms on a free occurrence, or leaves. */
function confirmCounted(
  state: MessagingState,
  delivery: StoredDelivery,
  counted: CountedLook,
  context: LookContext,
): StoredDelivery {
  const { path, total, prior } = counted;
  if (total <= prior) {
    return leave(state, delivery, "no-new-match", context);
  }
  // The outbox is the daemon's own store, so a claim lookup that fails is the daemon's fault: the row says
  // so, and the cycle still reports the failure.
  let taken: Set<number>;
  try {
    taken = state.claims.takenOrdinals({ path, normalized: delivery.normalizedHash });
  } catch (error) {
    context.failures.push(error);
    return record(state, delivery, "claims-unreadable", context.adopted);
  }
  const ordinal = freeOrdinal(taken, prior, total);
  if (ordinal === undefined) {
    return leave(state, delivery, "no-new-match", context);
  }
  let event: "transcriptMatch" | "lateNativeTranscriptMatch" = "transcriptMatch";
  if (delivery.state === "unverifiable" && delivery.delivery === "channel") {
    event = "lateNativeTranscriptMatch";
  }
  const confirmed = advance(state, delivery, {
    to: transitionDelivery({ kind: delivery.state }, { kind: event }),
    changes: { claim: { path, ordinal }, lastCheck: undefined, updatedAt: context.now },
  });
  taken.add(ordinal);
  return confirmed;
}

/**
 * One look at an actuated row's transcript: it confirms on the smallest occurrence past the baseline that no
 * confirmed row holds, or records why not. Anything the transcript cannot answer leaves the row actuated and
 * says why; it never silently confirms. Once the 180 s window has ended the look is the row's last:
 * whatever keeps it from confirming then settles it unverifiable with that reason. Only an outbox that cannot
 * say which occurrences are taken keeps it waiting past its window, since its text may be there; that failure
 * joins `failures`, and the next cycle looks again. Answers the row as it now stands.
 */
function confirm(state: MessagingState, delivery: StoredDelivery, failures: unknown[]): StoredDelivery {
  const deadline = deadlineOf(state, delivery);
  if (deadline === undefined) {
    return delivery;
  }
  const now = state.clock.now();
  const looked = lookAtTranscript(state, delivery);
  const context: LookContext = { deadline, now, adopted: looked.adopted, failures };
  if (looked.kind === "unanswered") {
    return leave(state, delivery, looked.check, context);
  }
  return confirmCounted(state, delivery, looked, context);
}

/**
 * The row as the outbox keeps it (docs/cli-reference.md). An actuated row past its window gets its last
 * look here, the same one the pump gives it, and the answer is the row that look leaves in the outbox:
 * confirmed when the text is there, unverifiable when it is not, or still actuated with `claims-unreadable`
 * when the outbox cannot say which occurrences are taken. Never a state the outbox does not hold: a caller
 * that waits on this row reads the same answer the next cycle starts from.
 *
 * The look's own failures are not reported here. A look whose write throws wrote nothing, so the answer is
 * the stored row as it was, still actuated, and the pump's next cycle, which finds it so, looks again and
 * reports the failure with the cycle's. The claims failure goes the same way.
 */
export function currentView(state: MessagingState, stored: StoredDelivery): StoredDelivery {
  const deadline = deadlineOf(state, stored);
  if (deadline === undefined || (stored.state !== "unverifiable" && state.clock.now() < deadline)) {
    return stored;
  }
  try {
    return confirm(state, stored, []);
  } catch (error) {
    state.logger?.warn("delivery status confirmation look failed; returning stored row", {
      messageId: stored.messageId,
      seat: stored.recipient,
      error,
    });
    return stored;
  }
}

/** Gives every actuated row its look; a row that throws joins the failures and does not stop the others. */
export function pumpConfirmation(state: MessagingState, recipient?: SeatName): unknown[] {
  const failures: unknown[] = [];
  for (const delivery of state.repository.listByState("actuated", recipient)) {
    try {
      const checked = confirm(state, delivery, failures);
      if (checked.lastCheck !== "claims-unreadable") {
        watchReceipt(state, checked);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}
