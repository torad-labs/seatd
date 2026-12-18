import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences around a card `agy` opens between turns once Desktop's input has closed, when no one can answer it. The
 * first (hosted seed 216005069): a model change sent to `agy` let a message go to the runner, and the card `agy` asked
 * next sent the message back to wait for it; the end of input had already refused the cards open when it began, so
 * the session closed with the message never given to `agy`. The same with the question read late, with a model `agy`
 * offers, with a question card in place of a permission, and with a mode change holding the message (hosted seed
 * -1841811935). Then the neighbours, which held: the card asked before the input closed, and a Send now or a Stop in
 * place of the close. Each holds every invariant, run on every check as `REGRESSIONS` are.
 */

const NEON: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const CLOSE: ModelOp = { kind: "close_input" };
const ASK: ModelOp = {
  kind: "ask",
  method: "session/request_permission",
  isIdReused: false,
  isUnread: false,
};
const UNREAD_ASK: ModelOp = { ...ASK, isUnread: true };
const ELICIT: ModelOp = { ...ASK, method: "elicitation/create" };

/** `agy` opens slowly; a message, one for later, and a model change wait; a turn ends and a message is typed. */
function upTo(change: ModelOp): readonly ModelOp[] {
  return [
    { kind: "slow_open", isSlow: true },
    USER,
    { kind: "user", priority: "later" },
    { kind: "initialize" },
    change,
    END_TURN,
    USER,
  ];
}

const TO_UNOFFERED: ModelOp = { kind: "set_model", isOffered: false, pick: 0 };
const TO_OFFERED: ModelOp = { kind: "set_model", isOffered: true, pick: 0 };

const CLOSE_REGRESSIONS: readonly Regression[] = [
  {
    name: "a message waiting for a card agy asks after Desktop's input closed reaches agy",
    ops: [...upTo(TO_UNOFFERED), CLOSE, END_TURN, END_TURN, ASK],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "the same with the question read only after the input closed",
    ops: [...upTo(TO_UNOFFERED), CLOSE, END_TURN, END_TURN, UNREAD_ASK],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "the same after a change to a model agy offers",
    ops: [...upTo(TO_OFFERED), CLOSE, END_TURN, END_TURN, ASK],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "the same with a question card agy asks after the input closed",
    ops: [...upTo(TO_UNOFFERED), CLOSE, END_TURN, END_TURN, ELICIT],
    flags: { model: NEON, effort: undefined },
  },
  {
    // Hosted seed -1841811935: a mode change, not a model change, is what held the message.
    name: "a message held behind a mode change reaches agy past a card asked after the input closed",
    ops: [
      { kind: "slow_open", isSlow: true },
      USER,
      { kind: "initialize" },
      { kind: "mode", mode: "default" },
      END_TURN,
      USER,
      CLOSE,
      END_TURN,
      ASK,
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "the card asked before Desktop's input closed holds no message past the close",
    ops: [...upTo(TO_UNOFFERED), ASK, CLOSE, END_TURN, END_TURN],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "a Send now in place of the close, then the card, leaves every message to run",
    ops: [...upTo(TO_UNOFFERED), { kind: "send_now", pick: 0 }, END_TURN, END_TURN, ASK],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "a Stop in place of the close, then the card, leaves every message to run or stopped",
    ops: [...upTo(TO_UNOFFERED), { kind: "interrupt" }, END_TURN, END_TURN, ASK],
    flags: { model: NEON, effort: undefined },
  },
];

export { CLOSE_REGRESSIONS };
