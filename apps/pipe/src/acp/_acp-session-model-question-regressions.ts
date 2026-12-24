import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which a message is steered into a turn while `agy` waits on a question the translator has not read yet
 * (`_acp-model-questions.ts`). The first: `agy` is lost and another opened to be given the turn again, and a message
 * typed since waits behind that steer, in the order sent. The other two: the person withdraws the steer and presses
 * Stop, in either order, and is told once that it was withdrawn. Each holds every invariant, run on every check as
 * `REGRESSIONS` are.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
const STOP: ModelOp = { kind: "interrupt" };
const DELIVER: ModelOp = { kind: "deliver" };
const UNREAD_ASK: ModelOp = {
  kind: "ask",
  ask: "leave",
  isUnread: true,
};
/** Desktop withdraws the second message it sent, the steer. */
const WITHDRAW_STEER: ModelOp = { kind: "cancel_message", pick: 1 };

const QUESTION_REGRESSIONS: readonly Regression[] = [
  {
    name: "a message typed after a steer lost with agy waits behind it, in the turn given again to the next agy",
    ops: [USER, { kind: "mode", mode: "dontAsk" }, UNREAD_ASK, USER, { kind: "exit" }, USER],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "a steer withdrawn and then stopped with its turn, is answered once: withdrawn",
    ops: [USER, UNREAD_ASK, USER, DELIVER, WITHDRAW_STEER, STOP],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "a steer stopped with its turn and then withdrawn, is answered once: withdrawn",
    ops: [USER, UNREAD_ASK, USER, STOP, DELIVER, WITHDRAW_STEER],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

export { QUESTION_REGRESSIONS };
