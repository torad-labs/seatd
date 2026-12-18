import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Exception } from "./_acp-session-config-exceptions.ts";
import { isGivenBackSpent, isLetGoByOwnCancel } from "./_acp-session-model-conditions.ts";

/*
 * The known violations of a message given back to `agy` with no read of it seen, judged
 * (`_acp-session-model-exceptions.ts` says how an exception is read). With no read seen, a Stop, an exit or a failure
 * gives a message again, but to the same `agy` only once without a read of its own seen since (`givenBack`); a prompt
 * `agy` cancelled on its own gives it once, as main does.
 */

const GIVEN_BACK_EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "a message agy let go of unread is given to agy again",
    subject: "a message agy held only as the copy it kept, which it reads and does not act on",
    verdict: "intended",
    why:
      "Agy answered the prompt of a steered message cancelled on its own, with no Stop asked for, and went on to " +
      "finish a later prompt of the turn. Whether it acted on the message is not known, and main gives it once, as " +
      "the pipe does: given again, it could run twice, which the person cannot take back, while one lost they can " +
      "send again. An own cancel is not a Stop, an exit or a failure, so no read evidence asks for it again: a read " +
      "of the prompt after it ended is agy reading the copy it kept, its own history, at which it is shown.",
    cite: "isReadByEnd, settleSteersAtTurnEnd",
    holdsFor: isLetGoByOwnCancel,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "user" },
      { kind: "withdraw", pick: 0 },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    invariant: "a message agy let go of unread is given to agy again",
    subject: "a message agy held only as the copy it kept, which it reads and does not act on",
    verdict: "intended",
    why:
      "With no read seen, a Stop, an exit or a failure gives a message again, but to the same agy only once without " +
      "a read of its own seen since: given at every further Stop, it would run once more each time, where main gives " +
      "it no more. It is not shown either, as no message agy let go of unread is, and the person can send it again. " +
      "An agy started in place of one that exited holding it was not given it, and is.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    invariant: "each Desktop turn ends with one result, naming the message that opened it",
    subject: "a result naming a message that opened no turn",
    verdict: "intended",
    why:
      "A message given back to agy as its own turn, which the same agy lets go of unread again with no read of its own " +
      "seen since, is not given a third time: its turn ends with its result, where it would otherwise go back to the " +
      "queue with none. Given at every further Stop or failure, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    invariant: "Desktop is told a message could not run only when agy could not start",
    subject: "an error result for a message agy did not hold, though agy never failed to start",
    verdict: "intended",
    why:
      "A message given back to agy as its own turn, whose prompt the same agy then fails with no read of its own seen " +
      "since, is not given a third time: its turn ends with the failure's result, where it would otherwise go back " +
      "to the queue. Given at every further failure, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "finish", end: "failed" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "a steered message agy was stopped before reading, in a turn that ended as a success",
    verdict: "intended",
    why:
      "A steered message given back to agy once already, which the same agy lets go of unread again with no read of " +
      "its own seen since, is not given a third time, and the turn it was given in ends as that turn ended. Given at " +
      "every further Stop, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
];

export { GIVEN_BACK_EXCEPTIONS };
