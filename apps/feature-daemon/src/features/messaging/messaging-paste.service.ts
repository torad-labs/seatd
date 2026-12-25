import { transitionDelivery } from "./delivery.machine.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { advance, commit, defer, refuse, settleActuated, waitForText } from "./messaging-outbox.service.ts";
import { type MessagingState, waitFor } from "./messaging-state.service.ts";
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

/** Where the paste left its row: settled or sent, or back in its queue with nothing sent. */
type Pasted = "passed" | "waiting";

/** Runs a write of a paste's outcome; a write that throws joins the cycle's failures and stops nothing else. */
function writeOutcome(write: () => Pasted, failures: unknown[]): Pasted {
  try {
    return write();
  } catch (error) {
    failures.push(error);
    return "passed";
  }
}

/** With bytes already accepted, losing the recipient is neither a refusal nor proof of submission. */
function writeSubmitFailure(state: MessagingState, ready: StoredDelivery, failure: SubmitFailure): Pasted {
  if (failure.kind === "inputNotTaken" && failure.wait !== undefined) {
    defer(state, ready);
    waitFor(state, ready, failure.wait);
    return "waiting";
  }
  if (failure.kind === "inputNotTaken" && failure.isPassing === true) {
    defer(state, ready);
    return "waiting";
  }
  if (failure.kind === "actuationUncertain") {
    advance(state, ready, {
      to: transitionDelivery({ kind: "actuating" }, { kind: failure.kind }).state,
      changes: { attempts: failure.attempts, screenHash: undefined, actuatedAt: state.clock.now() },
    });
  } else if (failure.kind === "seatGone") {
    advance(state, ready, { to: transitionDelivery({ kind: "actuating" }, { kind: "seatGone" }).state });
  } else if (failure.kind === "inputNotTaken") {
    refuse(state, ready, { reason: failure.reason });
  } else {
    refuse(state, ready, { reason: "paste marker in text" });
  }
  return "passed";
}

/** The write of what the closed loop answered (15-fleet-commands.md §4.2). */
function writeAnswer(state: MessagingState, ready: StoredDelivery, receipt: SubmitAnswer): Pasted {
  if (!receipt.ok) {
    return writeSubmitFailure(state, ready, receipt.error);
  }
  const answered = receipt.value;
  // A loop that never saw the input empty typed nothing, so the seat cannot have read the message and whatever
  // its input held is untouched: the row waits again, as it does when the text was there before its turn.
  if (answered.outcome.kind === INPUT_NOT_EMPTY) {
    defer(state, ready);
    waitForText(state, ready);
    return "waiting";
  }
  if (answered.outcome.kind === INPUT_UNAVAILABLE) {
    defer(state, ready);
    waitFor(state, ready, "input-not-shown");
    return "waiting";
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
  return "passed";
}

/**
 * The paste and the write of its outcome. From the intent write on the paste may have landed, so the row is
 * never typed again, unless the loop or the launcher answers that nothing was sent. A terminal error before the paste fails it; after the paste it is unverifiable. An outcome
 * that cannot be written leaves it `actuating` for the next cycle to settle. Each cause joins the cycle's failures.
 */
export async function paste(
  state: MessagingState,
  ready: StoredDelivery,
  options: { readonly failures: unknown[] },
): Promise<Pasted> {
  const { failures } = options;
  let answer: SubmitAnswer;
  try {
    // A name can follow a replacement while queued, but a single terminal loop belongs to one episode.
    const episode = ready.recipientEpisode ?? state.submit.liveRun?.(ready.recipient);
    answer = await state.submit.submit(ready.recipient, ready.text, {
      session: ready.recipientSession,
      isCurrent: (): boolean => state.submit.liveRun?.(ready.recipient) === episode,
    });
  } catch (error) {
    failures.push(error);
    return writeOutcome(() => {
      refuse(state, ready, { reason: "submit threw" });
      return "passed";
    }, failures);
  }
  if (!answer.ok && answer.error.kind === "actuationUncertain" && "cause" in answer.error) {
    failures.push(answer.error.cause);
  }
  return writeOutcome(() => writeAnswer(state, ready, answer), failures);
}
