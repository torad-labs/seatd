import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import type { Exception } from "./_acp-session-config-exceptions.ts";
import { isGivenBackSpent, isLetGoByOwnCancel } from "./_acp-session-model-conditions.ts";
import {
  isLateSteerJoinedUnread,
  isLateSteerNamingOpener,
  isLateSteerNeverEnded,
  isLetGoBySteerDoneThenOwnCancel,
} from "./_acp-session-model-late-conditions.ts";

/*
 * The known violations of a message given back to `agy` with no read of it seen, judged
 * (`_acp-session-model-exceptions.ts` says how an exception is read). With no read seen, a message is given again, but
 * to the same `agy` only once without a read of its own seen since (`givenBack`); past that it is answered in place of
 * a third give (`answerSpent`). A prompt `agy` cancelled on its own, read after, gives it once, as main does.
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
    invariant: "each Desktop turn ends with one result, naming the message that opened it",
    subject: "a result naming another message than the open turn's",
    verdict: "intended",
    why:
      "A message given again after its earlier agy let go of it was cancelled on its own as a steer came, and that " +
      "steer was refused. Before the turn settled, a card close steered the refused steer back into it; its prompt " +
      "finished done, so the turn ended with the opener's success result. A turn agy finished has read all it held, " +
      "so the opener is not given again. The model checker closed the opener's turn at the cancelled prompt and " +
      "opened the steer's turn, seeing that result as another message's.",
    cite: "watchFinish, settleSteersAtTurnEnd, wakeWaitingOnCards",
    holdsFor: isLateSteerNamingOpener,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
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
    subject: "a turn that never ended",
    verdict: "intended",
    why:
      "The same sequence: the refused steer given again and joined this turn before it settled finished done and " +
      "ended it with its opener's result. The model checker, having closed the opener's turn at the cancelled " +
      "prompt, opened the steer's turn and saw no result for it.",
    cite: "watchFinish, settleSteersAtTurnEnd, wakeWaitingOnCards",
    holdsFor: isLateSteerNeverEnded,
    minimal: [
      { kind: "user" },
      { kind: "read", isCut: false },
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
    invariant: "a message agy let go of unread is given to agy again",
    subject: "a message agy held only as the copy it kept, which it reads and does not act on",
    verdict: "intended",
    why:
      "The same sequence with a second message given with the opener's prompt: that prompt was cancelled on its own " +
      "as a steer came, and the refused steer was given again and finished done in the same turn before it settled. " +
      "A turn agy finished has read all it held, so neither the opener nor the message joined with it is given again. " +
      "The model checker closed the opener's turn at the cancelled prompt and saw the joined message let go.",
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
  {
    invariant: "a message agy refused or lost is given to it again, or its turn's result is an error",
    subject: "a steered message agy was stopped before reading, in a turn that ended as a success",
    verdict: "intended",
    why:
      "A steered message given back to agy once already, which the same agy lets go of unread again with no read of " +
      "its own seen since, is not given a third time, and the turn it was given in ends as that turn ended. A " +
      "prompt agy answered with an error other than a refusal at its door counts as a give, as agy may have held " +
      "it. Given at every further Stop, it would run once more each time.",
    cite: "unreadAtEnd, givenBack",
    holdsFor: isGivenBackSpent,
    minimal: [
      { kind: "user" },
      { kind: "interrupt" },
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "finish", end: "failed" },
      { kind: "read", isCut: false },
      { kind: "read", isCut: false },
      { kind: "finish", end: "cancelled" },
    ],
    flags: { ...DEFAULT_FLAGS, isLostCopyRead: true },
  },
];

export { GIVEN_BACK_EXCEPTIONS };
