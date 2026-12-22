import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Exception } from "./_acp-session-config-exceptions.ts";
import {
  isGivenBackSpent,
  isLetGoByOwnCancel,
  isReadAfterOwnCancelThenFailed,
} from "./_acp-session-model-conditions.ts";
import {
  isLateSteerJoinedUnread,
  isLetGoBySteerDoneThenOwnCancel,
} from "./_acp-session-model-late-conditions.ts";

/*
 * The known violations of a message given back to `agy` with no read of it seen, judged
 * (`_acp-session-model-exceptions.ts` says how an exception is read). With no read seen, a message is given again, but
 * to the same `agy` only once without a read of its own seen since (`givenBack`); past that it is answered in place of
 * a third give (`answerSpent`). A prompt `agy` cancelled on its own, read after, gives it once: its read is seen.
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
      "Agy answered the prompt of a steered message cancelled on its own, its transcript then showed it reading " +
      "that prompt, and the turn that showed the message ended with an error result. A read seen decides. Agy can " +
      "write a read after it has answered the prompt it reads (measured, 1.5.17), so a late read is not by itself " +
      "a kept copy. A copy agy kept at a Stop it reads and does not act on (1.5.32); whether it acts on one after " +
      "its own cancel has never been observed. Given again, it could run twice, which the person cannot take back. " +
      "One agy did not act on is shown in a turn that does not claim to be done, so they can send it again: it " +
      "says it failed, or that it was interrupted, which Desktop reads as stopped, even when the person pressed " +
      "no Stop and it was agy's own cancel that ended the turn.",
    cite: "noteSteerRead, settleSteersAtTurnEnd",
    holdsFor: isReadAfterOwnCancelThenFailed,
    minimal: [
      { kind: "user", priority: "later" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "finish", end: "failed" },
      { kind: "read", isCut: false },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "steer_cancelled" },
  },
  {
    invariant: "a message agy let go of unread is given to agy again",
    subject: "a message agy held only as the copy it kept, which it reads and does not act on",
    verdict: "intended",
    why:
      "Agy answered a steered message's prompt done as a newer steer came (the `steer_done` variant), with no read " +
      "of it seen, then cancelled a later prompt on its own and finished another. Whether it acted on the message " +
      "is not known, and main gives it once, as the pipe does: given again, it could run twice, which the person " +
      "cannot take back, while one lost they can send again. Giving it once shows it at agy's finish, not as a " +
      "resend.",
    cite: "isReadByEnd, settleSteersAtTurnEnd",
    holdsFor: isLetGoBySteerDoneThenOwnCancel,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: true, isUnread: true },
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
      "A message given to the agy started in place of one that exited, in a prompt that agy answered with an error " +
      "other than a refusal at its door, then given back and let go of unread again. That error does not say agy " +
      "never took the prompt, as a door refusal does: agy may have held the message and acted on it, so it is not " +
      "given a third time and is answered after the turn's result, as stopped when the turn was stopped and saying " +
      "it was not sent a third time otherwise, not left in Desktop's queue. A give a door refusal turns away is " +
      "none, and does not spend it.",
    cite: "unreadAtEnd, givenBack, isPromptNotAdmitted",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "finish", end: "failed" },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    invariant: "a message agy let go of unread is given to agy again",
    subject: "a message agy held only as the copy it kept, which it reads and does not act on",
    verdict: "intended",
    why:
      "A message joined with the opener's prompt was cancelled on its own as a steer came, and the refused steer was " +
      "given again and finished done in the same turn before it settled. A turn agy finished has read all it held, " +
      "so neither the opener nor the message joined with it is given again. The model checker sees the joined " +
      "message let go; the late-steer turn itself is closed as finished at the opener's success result.",
    cite: "watchFinish, settleSteersAtTurnEnd, wakeWaitingOnCards",
    holdsFor: isLateSteerJoinedUnread,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
      { kind: "ask", method: "elicitation/create", isIdReused: false, isUnread: false },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "mode", mode: "dontAsk" },
      { kind: "withdraw", pick: 0 },
      { kind: "finish", end: "failed" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: undefined, agentVariant: "steer_cancelled" },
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
      "A message given back to agy, whose prompt the same agy then fails with no read of its own seen since, is not " +
      "given a third time: as its turn's own message, the turn ends with the failure's result; given with it, it is " +
      "answered after that result with an error saying it was not sent a third time. Either would otherwise go back " +
      "to the queue, and given at every further failure, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "failed" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
];

export { GIVEN_BACK_EXCEPTIONS };
