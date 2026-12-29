import { transitionDelivery } from "./delivery.machine.ts";
import { draftWaitOf } from "./delivery.policy.ts";
import type { DeliveryState, StoredDelivery, StoredFailureKind } from "./delivery.types.ts";
import { type MessagingState, waitFor } from "./messaging-state.service.ts";
import { isTooShortToMatch, keepsTranscript } from "./messaging-transcript.service.ts";

/** What a submit answered for a row, which settles it in the outbox. */
interface SettleOptions {
  readonly attempts: number;
  readonly screenHash: number | undefined;
  readonly actuatedAt: number;
  readonly isSubmitSeen: boolean;
}

/** The row in state `to`, with what the submit answered written into it. */
function settledAs(delivery: StoredDelivery, answered: SettleOptions, to: DeliveryState): StoredDelivery {
  return {
    ...delivery,
    state: to.kind,
    failureReason: to.reason,
    attempts: answered.attempts,
    screenHash: answered.screenHash,
    actuatedAt: answered.actuatedAt,
    updatedAt: answered.actuatedAt,
  };
}

function readScreenHasStyles(state: MessagingState, delivery: StoredDelivery): boolean | undefined {
  try {
    return state.submit.screenHasStyles?.(delivery.recipient);
  } catch (error: unknown) {
    let message = "screen style read threw a non-error";
    if (error instanceof Error) {
      message = "screen style read failed";
    }
    state.logger?.info(message, {
      messageId: delivery.messageId,
      seat: delivery.recipient,
    });
    return undefined;
  }
}

/** Writes a row, and forgets its baseline file and what it waited for once it can no longer be confirmed. */
export function commit(state: MessagingState, next: StoredDelivery): void {
  state.repository.update(next);
  state.blocked.get(next.messageId)?.();
  state.blocked.delete(next.messageId);
  if (next.state === "confirmed" || next.state === "unverifiable" || next.state === "failed") {
    state.baselinePaths.delete(next.messageId);
    state.waits.delete(next.messageId);
  }
}

/** Writes the row into `to` with `changes`; every driver write goes through here. */
export function advance(
  state: MessagingState,
  delivery: StoredDelivery,
  options: { readonly to: DeliveryState; readonly changes?: Partial<StoredDelivery> },
): StoredDelivery {
  const { to, changes } = options;
  const next: StoredDelivery = {
    ...delivery,
    updatedAt: state.clock.now(),
    ...changes,
    state: to.kind,
    failureReason: to.reason,
  };
  commit(state, next);
  return next;
}

/** The row's state inside its turn: a queued row starts actuating (docs/cli-reference.md §4.2), a held one is. */
export function actuating(delivery: StoredDelivery): DeliveryState {
  if (delivery.state === "queued") {
    return transitionDelivery({ kind: "queued" }, { kind: "actuationStarted" }).state;
  }
  return { kind: delivery.state };
}

/**
 * Notes that the row waits for the text its seat's input holds, and answers what it waits for and how long it has.
 * Each wait logs once whether the screen carried any styles at all, never its words: on an unstyled screen a dim
 * suggestion reads as a draft, and the log is what tells the two apart later.
 */
export function waitForText(
  state: MessagingState,
  delivery: StoredDelivery,
): { readonly reason: ReturnType<typeof draftWaitOf>; readonly waitedMs: number } {
  const reason = draftWaitOf(state.submit.inputKind?.(delivery.recipient));
  if (state.waits.get(delivery.messageId)?.reason !== reason) {
    state.logger?.info("a message waits for the text in its seat's input to go", {
      messageId: delivery.messageId,
      seat: delivery.recipient,
      waitsFor: reason,
      hasScreenStyles: readScreenHasStyles(state, delivery) ?? null,
    });
  }
  return { reason, waitedMs: waitFor(state, delivery, reason) };
}

/**
 * Puts a row whose turn found it could not be sent now back in its queue. Its intent was
 * written, or it was held, but nothing was typed or handed over, so the next look may send it.
 */
export function defer(state: MessagingState, ready: StoredDelivery): void {
  advance(state, ready, {
    to: transitionDelivery({ kind: "actuating" }, { kind: "actuationDeferred" }).state,
    changes: { heldAt: undefined, holdReason: undefined },
  });
}

/** What a row fails with. */
export interface RefuseOptions {
  readonly reason: string;
  readonly failureKind?: StoredFailureKind | undefined;
}

/** Fails the row with `reason`; a queued row passes through `actuating` on the way, in the same write. */
export function refuse(state: MessagingState, delivery: StoredDelivery, options: RefuseOptions): void {
  const { reason, failureKind } = options;
  advance(state, delivery, {
    to: transitionDelivery(actuating(delivery), { kind: "actuationRefused", reason }).state,
    ...(failureKind !== undefined && { changes: { failureKind } }),
  });
}

/**
 * The row once its submit was answered: confirmed or unverifiable right away when no transcript can say, else
 * actuated. A body under 4 characters is inside too many turns for a transcript to tell its own
 * (docs/cli-reference.md §4.4), so no file is read for it: the closed loop's answer decides, confirmed when the
 * loop saw the text submitted and unverifiable when it did not.
 */
export function settleActuated(
  state: MessagingState,
  delivery: StoredDelivery,
  answered: SettleOptions,
): StoredDelivery {
  const actuated = transitionDelivery({ kind: "actuating" }, { kind: "actuationOk" }).state;
  if (isTooShortToMatch(state, delivery)) {
    return settledAs(
      delivery,
      answered,
      transitionDelivery(actuated, { kind: "tooShort", isSubmitSeen: answered.isSubmitSeen }).state,
    );
  }
  if (!keepsTranscript(state, delivery.recipient)) {
    return settledAs(
      delivery,
      answered,
      transitionDelivery(actuated, { kind: "providerNotConfirmable" }).state,
    );
  }
  return settledAs(delivery, answered, actuated);
}

/**
 * A row found `actuating` with no hold stamp: its daemon stopped between the intent write and the write of
 * the outcome, so the paste may or may not have landed. It is never submitted again, because a second paste is
 * a message the seat reads twice. It is resolved the way every other actuation is: as actuated at the last
 * moment the row was written, with no closed loop known to have seen it submitted. The transcript confirms it if
 * the text is there, on a look past the 180 s window too, since a row past its window gets one last look, and it
 * is settled unverifiable if the text is not. A body too short to match has no loop's answer to go on, so it is
 * unverifiable at once.
 */
export function settleInterrupted(state: MessagingState, row: StoredDelivery): void {
  commit(
    state,
    settleActuated(state, row, {
      attempts: row.attempts,
      screenHash: row.screenHash,
      actuatedAt: row.updatedAt,
      isSubmitSeen: false,
    }),
  );
}
