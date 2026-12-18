import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which `agy` asked a question the translator had not read yet, so it refused a message steered to it
 * then, and the translator held that refused steer in the turn (`_acp-model-questions.ts`). The first: `agy` was lost
 * and another opened to be given the turn again; the held steer waits for a step of that turn to end, which the
 * model's `agy` never signals, and a message typed after it waits behind it, in the order sent, where the checker had
 * counted the refused steer as given. The other two: the person withdrew the held steer and pressed Stop, in either
 * order, and was told it was withdrawn, which the checker did not count as its answer. The next two: `agy` refused a
 * turn's opening message at the door over its unread question after a message was steered over it, and the turn
 * ended as that message's success, the opening message never given again nor reported (#89); now the turn ends as
 * the error its refusal is (`acp-refused-opener.service.ts`). The last: `agy` asks a file read under the id of its
 * unread question, the translator refuses the read, and a message typed while the question's card is open waits for
 * Desktop's answer, as `agy` still waits on it; the checker had counted the refusal as the question's answer
 * (`_acp-model-questions.ts`). Each holds every invariant, run on every check as `REGRESSIONS` are.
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
  {
    // Seed -1893716330, the #89 exception's sequence: the question and the read asked after it wait unread together.
    name: "an opening message agy refused over a question not yet read, with a message steered over it, ends as an error",
    ops: [
      USER,
      { kind: "finish", end: "end_turn" },
      UNREAD_ASK,
      USER,
      { kind: "ask", method: "fs/read_text_file", isIdReused: true, isUnread: false },
      USER,
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    // Hosted seed 413006426: agy withdrew the unread question, which woke the refused steer into the opener's turn.
    name: "the same when agy withdraws the question it had not had read, and the steer is given again",
    ops: [
      USER,
      { kind: "finish", end: "end_turn" },
      UNREAD_ASK,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      { kind: "withdraw", pick: 0 },
      USER,
      USER,
      DELIVER,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    // Seed 1351427063: the translator's refusal of the file read ended, in the checker's count, the question agy had
    // asked under the same id before it, which the translator had not read yet and Desktop had not answered.
    name: "a message typed while agy waits on a question it shares an id with an answered request waits for the answer",
    ops: [
      { kind: "initialize" },
      UNREAD_ASK,
      USER,
      { kind: "ask", method: "fs/read_text_file", isIdReused: true, isUnread: false },
      USER,
      DELIVER,
      USER,
      { kind: "answer", pick: 0, isAllowed: true },
      { kind: "finish", end: "end_turn" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
];

export { QUESTION_REGRESSIONS };
