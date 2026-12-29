import type { SeatName } from "#kernel/seat-name.ts";
import { SCREEN_HOLDS_TEXT } from "./delivery.policy.ts";
import type { HoldReason, StoredDelivery, WaitReason } from "./delivery.types.ts";
import type { MessageChannelOutcome } from "./message-channel.port.ts";
import { deliverOverChannel, holdNative, prepareChannel } from "./messaging-channel.service.ts";
import {
  actuating,
  advance,
  defer,
  type RefuseOptions,
  refuse,
  waitForText,
} from "./messaging-outbox.service.ts";
import { paste } from "./messaging-paste.service.ts";
import { isCurrentRecipient, type MessagingState, waitFor } from "./messaging-state.service.ts";
import { baselineBeforePaste, baselineChanges } from "./messaging-transcript.service.ts";
import { isUnsent } from "./messaging-withdraw.service.ts";
import type { LauncherWait } from "./submit.port.ts";

/** Where a row's turn at its seat left it: still before its paste (held, or as the store had it), or past it. */
type TurnOutcome = "waiting" | "passed";

/**
 * What the pre-paste gates decided: paste the row (its intent now written), leave it waiting because no paste may
 * start now, or it is settled already.
 */
type Gated =
  | {
      readonly kind: "ready";
      readonly row: StoredDelivery;
      send?(): Promise<MessageChannelOutcome>;
    }
  | Waited;

/** What the modal probe saw: a clear frame, a modal, or a frame it could not read. */
type ModalProbe =
  | { readonly kind: "clear" }
  | { readonly kind: "modal" }
  | { readonly kind: "failed"; readonly error: unknown };

/** Reads the frame for a modal; a probe that throws says so instead of answering either way. */
function probeModal(state: MessagingState, seat: SeatName): ModalProbe {
  try {
    if (state.submit.isModalHeld?.(seat) ?? false) {
      return { kind: "modal" };
    }
    return { kind: "clear" };
  } catch (error) {
    return { kind: "failed", error };
  }
}

/** The reason a hold is held for, by what the probe saw: a modal, or a frame it could not read. */
function holdCauseOf(probe: { readonly kind: "modal" | "failed" }): HoldReason {
  if (probe.kind === "modal") {
    return "modal-held";
  }
  return "modal-probe-failed";
}

/** What a gate that keeps a row from its paste came to: the row waits on, or it is settled failed. */
type Waited = { readonly kind: "settled" } | Paused;

interface Paused {
  readonly kind: "paused";
}

/**
 * Holds the paste for as long as a modal shows (docs/cli-reference.md §4.5): it closes when someone answers it, and
 * the row goes on the first clear frame. The stamp is written when the hold starts or its reason changes, and is
 * the stored proof that nothing was pasted.
 */
function holdForModal(state: MessagingState, delivery: StoredDelivery, holdReason: HoldReason): Paused {
  waitFor(state, delivery, holdReason);
  if (delivery.holdReason !== holdReason) {
    const now = state.clock.now();
    advance(state, delivery, {
      to: actuating(delivery),
      changes: { heldAt: delivery.heldAt ?? now, holdReason, updatedAt: now },
    });
  }
  return { kind: "paused" };
}

/**
 * Waits for an input that holds text to empty, however long it takes: the text is a draft someone is writing, a
 * message the program moved back to its input, or the message before this one that a busy program has not taken yet,
 * and no key that would clear it is ever sent. A program whose profile names neither a box nor a composer has its
 * whole screen read as its input, so nothing says its text will ever go: there the row fails after the window, and
 * the failure says how to type into such a seat.
 */
function waitForDraft(state: MessagingState, row: StoredDelivery): Waited {
  const { reason, waitedMs } = waitForText(state, row);
  if (reason === "screen-holds-text" && waitedMs >= state.draftWaitWindowMs) {
    refuse(state, row, { reason: SCREEN_HOLDS_TEXT });
    return { kind: "settled" };
  }
  return { kind: "paused" };
}

/** One look of a wait that has an end, since what it waits for may never come: past the window the row fails. */
function waitWithin(
  state: MessagingState,
  row: StoredDelivery,
  wait: { readonly reason: WaitReason; readonly windowMs: number; readonly failure: RefuseOptions },
): Waited {
  if (waitFor(state, row, wait.reason) < wait.windowMs) {
    return { kind: "paused" };
  }
  refuse(state, row, wait.failure);
  return { kind: "settled" };
}

/**
 * Waits for the current owner's launcher. Each pass checks the recipient again before writing anything.
 * The sender can withdraw the row throughout this wait.
 */
function waitForLauncher(state: MessagingState, row: StoredDelivery, refusal: LauncherWait): Waited {
  waitFor(state, row, refusal.wait);
  return { kind: "paused" };
}

/**
 * The intent write, the last write before the paste: the row is `actuating` with no hold stamp from here until
 * its outcome is written. That is what lets a restart retry a held or queued row but never one in this state.
 *
 * The baseline is taken again here, just before the paste, from the file the seat writes now
 * (docs/cli-reference.md §4.4). Every copy of the message in that file at this moment is an older one, since
 * the row is pasted only after this write. So a seat that started a new session (`/clear`) after the send has
 * its baseline read from the new file the paste lands in, never from the old file's size, and a seat with no
 * transcript at the send takes one now when it can be found. A transcript that cannot be found or read here
 * keeps the baseline the row has. A message too short to match reads no file here either.
 */
function writeIntent(state: MessagingState, delivery: StoredDelivery): StoredDelivery {
  state.waits.delete(delivery.messageId);
  const current = baselineBeforePaste(state, delivery);
  const ready = advance(state, delivery, {
    to: actuating(delivery),
    changes: { heldAt: undefined, holdReason: undefined, ...baselineChanges(current) },
  });
  if (current !== undefined) {
    state.baselinePaths.set(ready.messageId, current.path);
  }
  return ready;
}

/**
 * Resolve and reserve a native target before intent. Pacing defers without consuming a refusal's retry
 * window: only fresh proof that the channel is still unavailable can expire that hold.
 */
function passNative(state: MessagingState, row: StoredDelivery): Gated {
  const prepared = prepareChannel(state, row);
  if (prepared?.kind === "waits") {
    if (row.state === "actuating") {
      // The time an earlier refusal held it no longer counts: a refusal after this wait has its whole window.
      defer(state, row);
    }
    return waitForLauncher(state, row, prepared);
  }
  if (prepared?.kind === "refused" && prepared.retryable === true) {
    if (holdNative(state, row, { since: row.heldAt, reason: prepared.reason }) === "passed") {
      return { kind: "settled" };
    }
    return { kind: "paused" };
  }
  if (prepared === undefined || prepared.kind === "refused") {
    refuse(state, row, { reason: prepared?.reason ?? "native channel is unavailable" });
    return { kind: "settled" };
  }
  if (prepared.kind === "deferred") {
    state.waits.delete(row.messageId);
    return { kind: "paused" };
  }
  const targeted = { ...row, nativeSessionId: prepared.target.sessionId };
  return { kind: "ready", row: writeIntent(state, targeted), send: prepared.send };
}

/** A person's turn to a pipe seat goes to its launcher as a line, once the launcher can take one. */
function passPipe(state: MessagingState, row: StoredDelivery): Gated {
  if (state.submit.takesPipeTurns?.(row.recipient) !== true) {
    refuse(state, row, { reason: "pipe seat: its input belongs to the program that started it" });
    return { kind: "settled" };
  }
  const refusal = state.submit.launcherWait?.(row.recipient, row.recipientSession);
  if (refusal !== undefined) {
    return waitForLauncher(state, row, refusal);
  }
  return { kind: "ready", row: writeIntent(state, row) };
}

/**
 * Everything before the paste, in the seat's turn. A probe that cannot read the frame cannot show it clear of
 * a modal, so the paste waits as it would for one; the probe's error joins the cycle's failures, so it is logged.
 * A frame clear of modals still waits for the program's input box when its harness draws one, and for an input that
 * holds text to empty.
 */
function passGates(state: MessagingState, row: StoredDelivery, failures: unknown[]): Gated {
  if (state.submit.isPaused?.() === true) {
    return { kind: "paused" };
  }
  // The new daemon can drive a queued row before the surviving launcher registers its input.
  if (
    row.recipientEpisode !== undefined &&
    state.submit.isReconnecting?.(row.recipient, row.recipientEpisode) === true
  ) {
    if (isCurrentRecipient(state.submit, row)) {
      waitFor(state, row, "seat-reconnecting");
      return { kind: "paused" };
    }
    return waitWithin(state, row, {
      reason: "seat-reconnecting",
      windowMs: state.inputWaitWindowMs,
      failure: { reason: "seat gone" },
    });
  }
  if (!isCurrentRecipient(state.submit, row)) {
    refuse(state, row, { reason: "seat gone" });
    return { kind: "settled" };
  }
  if (row.delivery === "channel") {
    return passNative(state, row);
  }
  if (state.submit.isPipeSeat?.(row.recipient) === true) {
    return passPipe(state, row);
  }
  if (state.submit.isShellSeat(row.recipient)) {
    refuse(state, row, { reason: "shell seat: submit types and executes" });
    return { kind: "settled" };
  }
  const probe = probeModal(state, row.recipient);
  if (probe.kind === "failed") {
    failures.push(probe.error);
  }
  if (probe.kind !== "clear") {
    return holdForModal(state, row, holdCauseOf(probe));
  }
  if (!(state.submit.isInputShown?.(row.recipient) ?? true)) {
    // Nothing was typed, and a program slow to start draws its box when it can: a seat that ends settles the row.
    waitFor(state, row, "input-not-shown");
    return { kind: "paused" };
  }
  if (state.submit.holdsDraft?.(row.recipient) === true) {
    return waitForDraft(state, row);
  }
  return { kind: "ready", row: writeIntent(state, row) };
}

/**
 * One row's turn at its seat's input: the shell wall, the modal probe, the wait for the input box, the intent
 * write, the paste and the write of its outcome, with nothing else typing into the seat. Nothing is written
 * before the turn begins, so a daemon that stops while the row waits for it leaves the row as it was, and the
 * next daemon drives it.
 * It never rejects: every failure joins the cycle's.
 */
function takeTurn(state: MessagingState, listed: StoredDelivery, failures: unknown[]): Promise<TurnOutcome> {
  let row: StoredDelivery | undefined;
  let gated: Gated;
  try {
    // The lane listed its rows before the turns ahead of this one, and a row may have been withdrawn since.
    row = state.repository.get(listed.messageId);
    if (row === undefined || !isUnsent(row)) {
      return Promise.resolve("passed");
    }
    gated = passGates(state, row, failures);
  } catch (error) {
    // Nothing was typed. Whether the shell check, the write of a hold or refusal, or the intent write threw,
    // the stored row is as it was, queued or held, and the next cycle drives it again.
    failures.push(error);
    return Promise.resolve("waiting");
  }
  if (gated.kind === "paused") {
    return Promise.resolve("waiting");
  }
  if (gated.kind === "settled") {
    return Promise.resolve("passed");
  }
  if (row.delivery === "channel") {
    return deliverOverChannel(state, gated.row, { failures, send: gated.send, heldSince: row.heldAt });
  }
  return paste(state, gated.row, { failures });
}

/**
 * One seat/route lane's rows, one after another in enqueue order: the held rows and the queued ones, each list already
 * oldest first, merged by when they were enqueued (a stable sort keeps a held row first on a tie). The lane
 * stops at the first row its turn leaves before the paste, held for a modal or left as it was by a failure,
 * so no newer row is ever pasted ahead of it (docs/cli-reference.md §6); the rows behind it wait for the next
 * look. A row that settles, failed included, does not stop them. The lane resolves with every failure and
 * never rejects.
 */
export async function driveLane(state: MessagingState, rows: readonly StoredDelivery[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  const ordered = [...rows].sort((left, right) => left.enqueuedAt - right.enqueuedAt);
  for (const row of ordered) {
    let outcome: TurnOutcome;
    if (row.delivery === "channel") {
      outcome = await takeTurn(state, row, failures);
    } else {
      outcome = await state.seatInput.exclusive(row.recipient, () => takeTurn(state, row, failures));
    }
    if (outcome === "waiting") {
      // Includes a launcher or terminal that became unavailable *after* preflight.
      if (
        state.wake &&
        state.watchInput &&
        !state.blocked.has(row.messageId) &&
        state.waits.has(row.messageId)
      ) {
        const { recipient } = row;
        state.blocked.set(
          row.messageId,
          state.watchInput(recipient, () => state.wake?.(recipient)),
        );
      }
      break;
    }
  }
  return failures;
}
