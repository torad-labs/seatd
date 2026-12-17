import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which `agy` asked a question the translator had not read yet, so it refused a message steered to it
 * then, and the translator held that refused steer in the turn (`_acp-model-questions.ts`). The first: `agy` was lost
 * and another opened to be given the turn again; the held steer waits for a step of that turn to end, which the
 * model's `agy` never signals, and a message typed after it waits behind it, in the order sent, where the checker had
 * counted the refused steer as given. The other two: the person withdrew the held steer and pressed Stop, in either
 * order, and was told it was withdrawn, which the checker did not count as its answer. Each holds every invariant,
 * run on every check as `REGRESSIONS` are.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
const STOP: ModelOp = { kind: "interrupt" };
const DELIVER: ModelOp = { kind: "deliver" };
const UNREAD_ASK: ModelOp = {
  kind: "ask",
  method: "session/request_permission",
  isIdReused: false,
  isUnread: true,
};
/** Desktop withdraws the second message it sent, the steer `agy` refused. */
const WITHDRAW_STEER: ModelOp = { kind: "cancel_message", pick: 1 };

const QUESTION_REGRESSIONS: readonly Regression[] = [
  {
    name: "a message typed after a steer the lost agy refused waits behind it, in the turn given again to the next agy",
    ops: [
      USER,
      { kind: "mode", mode: "dontAsk" },
      UNREAD_ASK,
      USER,
      { kind: "exit", isPromptFirst: false },
      USER,
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "a steer agy refused, withdrawn and then stopped with its turn, is answered once: withdrawn",
    ops: [USER, UNREAD_ASK, USER, DELIVER, WITHDRAW_STEER, STOP],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "a steer agy refused, stopped with its turn and then withdrawn, is answered once: withdrawn",
    ops: [USER, UNREAD_ASK, USER, STOP, DELIVER, WITHDRAW_STEER],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

export { QUESTION_REGRESSIONS };
