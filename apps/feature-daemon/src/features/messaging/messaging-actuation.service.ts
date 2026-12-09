import type { SeatName } from "#kernel/seat-name.ts";
import { draftReasonOf, INPUT_NOT_SHOWN } from "./delivery.policy.ts";
import type { HoldReason, StoredDelivery } from "./delivery.types.ts";
import type { MessageChannelOutcome } from "./message-channel.port.ts";
import { deliverOverChannel, holdNative, prepareChannel } from "./messaging-channel.service.ts";
import { actuating, advance, refuse, settleInterrupted } from "./messaging-outbox.service.ts";
import { paste } from "./messaging-paste.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";
import { baselineBeforePaste, baselineChanges } from "./messaging-transcript.service.ts";

/** Where a row's turn at its seat left it: still before its paste (held, or as the store had it), or past it. */
type TurnOutcome = "waiting" | "passed";

/**
 * What the pre-paste gates decided: paste the row (its intent now written), hold it for a modal, leave it as
 * the store has it because no paste may start now, or it is settled already.
 */
type Gated =
  | {
      readonly kind: "ready";
      readonly row: StoredDelivery;
      send?(): Promise<MessageChannelOutcome>;
    }
  | { readonly kind: "paused" }
  | HoldVerdict;

/** What holding a row for a modal came to: it waits held, or its hold gave up and settled it. */
type HoldVerdict = { readonly kind: "held" } | { readonly kind: "settled" };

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

/**
 * Holds the paste while a modal shows (15-fleet-commands.md §4.5): stamp the first hold, give up 20 s after it.
 * A probe that saw the modal decides the reason for the rest of the hold; failed probes alone give up with
 * `modal-probe-failed`. The stamp is written only when the hold starts or its reason changes.
 */
function holdOrGiveUp(state: MessagingState, delivery: StoredDelivery, cause: HoldReason): HoldVerdict {
  const now = state.clock.now();
  // A row whose frame was clear of modals since its last hold is held anew: the first hold's start no longer times
  // this modal. A wait on the row's input keeps its own start, so a draft that stays still fails the row in its
  // window however many modals come and go.
  const isNewHold = state.clearSinceHold.delete(delivery.messageId);
  let heldAt = delivery.heldAt ?? now;
  let holdReason: HoldReason = cause;
  if (isNewHold) {
    heldAt = now;
  } else if (delivery.holdReason === "modal-held") {
    holdReason = "modal-held";
  }
  if (now - heldAt >= state.modalHoldWindowMs) {
    refuse(state, delivery, { reason: holdReason });
    return { kind: "settled" };
  }
  if (delivery.state !== "actuating" || delivery.heldAt !== heldAt || delivery.holdReason !== holdReason) {
    advance(state, delivery, { to: actuating(delivery), changes: { heldAt, holdReason, updatedAt: now } });
  }
  return { kind: "held" };
}

/**
 * Waits for the seat's program to draw its input box (15-fleet-commands.md §4.5). A program that has just started
 * draws none for a few seconds, and the closed loop would look for an input that is not there yet, see it never
 * empty and fail the row before the program could take it. So the row is left as the store has it, nothing
 * written or typed, and looked at again next cycle, until the box shows or this daemon has found it missing for
 * the window; then it fails with nothing pasted, and a resend is safe.
 */
function waitForInput(state: MessagingState, row: StoredDelivery): Waited {
  return waitOrRefuse(state, row, {
    since: state.inputWaitSince,
    windowMs: state.inputWaitWindowMs,
    reason: INPUT_NOT_SHOWN,
  });
}

/**
 * Waits for an input that holds text to empty. The text is a draft someone is writing, a message the program moved
 * back to its input, or the message before this one that a busy program has not taken yet, and no key that would
 * clear it is ever sent. So the row is left as the store has it, nothing written or typed, and looked at again next
 * cycle, until the input is empty, or holds text on a look made once the window has passed since this daemon first
 * found text in it; then it fails with nothing pasted and that text as it was, and a resend is safe once the input
 * is empty. The window is one stretch of the clock from that first look: the time a modal covers the input counts,
 * so the wait has one end whatever shows over the input, and the row fails only on a look that sees text there.
 */
function waitForDraft(state: MessagingState, row: StoredDelivery): Waited {
  return waitOrRefuse(state, row, {
    since: state.draftWaitSince,
    windowMs: state.draftWaitWindowMs,
    reason: draftReasonOf(state.submit.inputKind?.(row.recipient)),
  });
}

/** What a wait before the paste came to: the row waits on, or its window ran out and it is settled failed. */
type Waited = { readonly kind: "settled" } | { readonly kind: "paused" };

/** One look of a wait kept in memory: the row is refused with `reason` once it has waited the window, and waits on until then. */
function waitOrRefuse(
  state: MessagingState,
  row: StoredDelivery,
  wait: { readonly since: Map<string, number>; readonly windowMs: number; readonly reason: string },
): Waited {
  const now = state.clock.now();
  const since = wait.since.get(row.messageId) ?? now;
  if (now - since >= wait.windowMs) {
    wait.since.delete(row.messageId);
    refuse(state, row, { reason: wait.reason });
    return { kind: "settled" };
  }
  wait.since.set(row.messageId, since);
  return { kind: "paused" };
}

/**
 * The intent write, the last write before the paste: the row is `actuating` with no hold stamp from here until
 * its outcome is written. That is what lets a restart retry a held or queued row but never one in this state.
 *
 * The baseline is taken again here, just before the paste, from the file the seat writes now
 * (15-fleet-commands.md §4.4). Every copy of the message in that file at this moment is an older one, since
 * the row is pasted only after this write. So a seat that started a new session (`/clear`) after the send has
 * its baseline read from the new file the paste lands in, never from the old file's size, and a seat with no
 * transcript at the send takes one now when it can be found. A transcript that cannot be found or read here
 * keeps the baseline the row has. A message too short to match reads no file here either.
 */
function writeIntent(state: MessagingState, delivery: StoredDelivery): StoredDelivery {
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
    return { kind: "paused" };
  }
  const targeted = { ...row, nativeSessionId: prepared.target.sessionId };
  return { kind: "ready", row: writeIntent(state, targeted), send: prepared.send };
}

/**
 * Everything before the paste, in the seat's turn. A probe that cannot read the frame cannot show it clear of
 * a modal, so the paste waits as it would for one; the probe's error joins the cycle's failures, so it is logged.
 * A frame clear of modals still waits for the program's input box when its harness draws one, and for an input that
 * holds text to empty.
 */
function passGates(state: MessagingState, row: StoredDelivery, failures: unknown[]): Gated {
  // No paste may start at all, as while the daemon stops: nothing is written, so the next daemon drives the
  // row as this one found it. It is not a modal, so it neither starts nor runs down a modal hold's 20 s.
  if (state.submit.isPaused?.() === true) {
    return { kind: "paused" };
  }
  // A native inbox is independent of the terminal, its editor and its modals, and nothing is typed into it, so
  // neither wall below applies. Its own refusal is authoritative. A pipe seat's messages take this route.
  if (row.delivery === "channel") {
    return passNative(state, row);
  }
  // The walls first: a seat behind one is never typed into, so holding it for a modal would only delay the refusal.
  // A pipe seat's input is its caller's, whatever its program is, so it is refused before the shell wall, unless its
  // program reads a person's own turn as a line its launcher writes. It has no screen, so no modal or input box holds it.
  if (state.submit.isPipeSeat?.(row.recipient) === true) {
    if (state.submit.takesPipeTurns?.(row.recipient) === true) {
      return { kind: "ready", row: writeIntent(state, row) };
    }
    refuse(state, row, { reason: "pipe seat: its input belongs to the program that started it" });
    return { kind: "settled" };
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
    return holdOrGiveUp(state, row, holdCauseOf(probe));
  }
  if (row.heldAt !== undefined) {
    state.clearSinceHold.add(row.messageId);
  }
  if (!(state.submit.isInputShown?.(row.recipient) ?? true)) {
    return waitForInput(state, row);
  }
  state.inputWaitSince.delete(row.messageId);
  if (state.submit.holdsDraft?.(row.recipient) === true) {
    return waitForDraft(state, row);
  }
  state.draftWaitSince.delete(row.messageId);
  const ready = writeIntent(state, row);
  // Dropped only once the intent is written: a write that throws leaves the row held, and a modal that shows next
  // must still find that its frame was clear.
  state.clearSinceHold.delete(row.messageId);
  return { kind: "ready", row: ready };
}

/**
 * One row's turn at its seat's input: the shell wall, the modal probe, the wait for the input box, the intent
 * write, the paste and the write of its outcome, with nothing else typing into the seat. Nothing is written
 * before the turn begins, so a daemon that stops while the row waits for it leaves the row as it was, and the
 * next daemon drives it.
 * It never rejects: every failure joins the cycle's.
 */
function takeTurn(state: MessagingState, row: StoredDelivery, failures: unknown[]): Promise<TurnOutcome> {
  let gated: Gated;
  try {
    gated = passGates(state, row, failures);
  } catch (error) {
    // Nothing was typed. Whether the shell check, the write of a hold or refusal, or the intent write threw,
    // the stored row is as it was, queued or held, and the next cycle drives it again.
    failures.push(error);
    return Promise.resolve("waiting");
  }
  if (gated.kind === "held" || gated.kind === "paused") {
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

/** A lane is one seat's rows on one route: the unit that goes strictly in order. */
function laneKey(row: StoredDelivery): string {
  return JSON.stringify([row.recipient, row.delivery ?? "terminal"]);
}

function joinLane(lanes: Map<string, StoredDelivery[]>, row: StoredDelivery): void {
  const key = laneKey(row);
  const lane = lanes.get(key);
  if (lane === undefined) {
    lanes.set(key, [row]);
  } else {
    lane.push(row);
  }
}

/** What a look at the lanes is given: where a failure goes, and whether a lane is being driven already. */
interface LaneLook {
  readonly failures: unknown[];
  isBusy(key: string): boolean;
}

/** A held row joins its lane; any other row `actuating` is settled where it is, and a failure to settle joins `failures`. */
function joinOrSettle(
  state: MessagingState,
  into: { readonly lanes: Map<string, StoredDelivery[]>; readonly failures: unknown[] },
  row: StoredDelivery,
): void {
  if (row.heldAt !== undefined) {
    joinLane(into.lanes, row);
    return;
  }
  try {
    settleInterrupted(state, row);
  } catch (error) {
    into.failures.push(error);
  }
}

/**
 * The rows to drive now, by lane. `isBusy` says whether a lane is being driven already, and notes that it has
 * more to look at; a busy lane's rows are left alone, since one of them may be in its paste. Any other row still
 * `actuating` was left there by an earlier daemon or cycle: a held row was never submitted and waits for its
 * modal. Any other was left between its intent write and the write of its outcome, so it may have been
 * submitted; settling it types nothing, so it is settled here rather than in its seat's lane, and a failure to
 * settle it joins `failures`.
 */
export function collectLanes(state: MessagingState, options: LaneLook): Map<string, StoredDelivery[]> {
  const { failures, isBusy } = options;
  const lanes = new Map<string, StoredDelivery[]>();
  for (const row of state.repository.listByState("actuating")) {
    if (!isBusy(laneKey(row))) {
      joinOrSettle(state, { lanes, failures }, row);
    }
  }
  for (const row of state.repository.listByState("queued")) {
    if (!isBusy(laneKey(row))) {
      joinLane(lanes, row);
    }
  }
  return lanes;
}

/**
 * One seat/route lane's rows, one after another in enqueue order: the held rows and the queued ones, each list already
 * oldest first, merged by when they were enqueued (a stable sort keeps a held row first on a tie). The lane
 * stops at the first row its turn leaves before the paste, held for a modal or left as it was by a failure,
 * so no newer row is ever pasted ahead of it (15-fleet-commands.md §6); the rows behind it wait for the next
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
      break;
    }
  }
  return failures;
}
