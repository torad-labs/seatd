import { transitionDelivery } from "./delivery.machine.ts";
import { draftReasonOf, INPUT_HIDDEN } from "./delivery.policy.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { advance, commit, refuse, settleActuated } from "./messaging-outbox.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";
import type { SubmitFailure, SubmitPort } from "./submit.port.ts";

type SubmitAnswer = Awaited<ReturnType<SubmitPort["submit"]>>;

/**
 * How a closed loop ends when the input held text for its whole first look, or was not drawn
 * (06-state-machines.md §3). Either way it sent the seat no key.
 */
const INPUT_NOT_EMPTY = "inputNotEmpty";
const INPUT_UNAVAILABLE = "inputUnavailable";
/** How a closed loop ends when it saw the input clear after its Enter. */
const SUBMITTED = "submitted";

/** Runs a write of a paste's outcome; a write that throws joins the cycle's failures and stops nothing else. */
function writeOutcome(write: () => void, failures: unknown[]): void {
  try {
    write();
  } catch (error) {
    failures.push(error);
  }
}

/** A submit the daemon refused: the seat is gone, the text carried the paste marker, or no launcher took its line. */
function writeRefusedSubmit(state: MessagingState, ready: StoredDelivery, failure: SubmitFailure): void {
  if (failure.kind === "seatGone") {
    advance(state, ready, { to: transitionDelivery({ kind: "actuating" }, { kind: "seatGone" }).state });
  } else if (failure.kind === "inputNotTaken") {
    refuse(state, ready, { reason: failure.reason });
  } else {
    refuse(state, ready, { reason: "paste marker in text" });
  }
}

/** The write of what the closed loop answered (15-fleet-commands.md §4.2). */
function writeAnswer(state: MessagingState, ready: StoredDelivery, receipt: SubmitAnswer): void {
  if (!receipt.ok) {
    writeRefusedSubmit(state, ready, receipt.error);
    return;
  }
  const answered = receipt.value;
  // A loop that never saw the input empty typed nothing, so the seat cannot have read the message and whatever
  // its input held is untouched: the row fails at once, with the reason that says which it was, and the caller
  // knows a resend is safe (15-fleet-commands.md §4.2).
  if (answered.outcome.kind === INPUT_NOT_EMPTY) {
    refuse(state, ready, { reason: draftReasonOf(state.submit.inputKind?.(ready.recipient)) });
    return;
  }
  if (answered.outcome.kind === INPUT_UNAVAILABLE) {
    refuse(state, ready, { reason: INPUT_HIDDEN });
    return;
  }
  // Every other answered loop sent the paste, so it is `actuationOk` whatever it saw after: an echo the loop
  // missed, or an Enter a busy TUI took without clearing its input, may still have been read. A refusal here
  // would have the caller send the message again and the seat read it twice. The transcript, or the
  // deadline, says what became of it.
  commit(
    state,
    settleActuated(state, ready, {
      attempts: answered.outcome.attempts,
      screenHash: answered.screenHash,
      actuatedAt: state.clock.now(),
      isSubmitSeen: answered.outcome.kind === SUBMITTED,
    }),
  );
}

/**
 * The paste and the write of its outcome. From the intent write on the paste may have landed, so the row is
 * never typed again: a submit that throws fails it with `submit threw`, and an outcome that cannot be written
 * leaves it `actuating` for the next cycle to settle as possibly pasted. Each cause joins the cycle's failures.
 */
export async function paste(
  state: MessagingState,
  ready: StoredDelivery,
  options: { readonly failures: unknown[] },
): Promise<"passed"> {
  const { failures } = options;
  let answer: SubmitAnswer;
  try {
    answer = await state.submit.submit(ready.recipient, ready.text, { at: ready.enqueuedAt });
  } catch (error) {
    failures.push(error);
    writeOutcome(() => refuse(state, ready, { reason: "submit threw" }), failures);
    return "passed";
  }
  writeOutcome(() => writeAnswer(state, ready, answer), failures);
  return "passed";
}
