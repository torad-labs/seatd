import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which a message sent "later" waits while `agy`'s permission card is open, which the session used to let
 * go: it was shown as sent, never run, and its turn ended as a success on a later message's answer (#89). No message
 * starts a turn while a card is open, and one typed after it answers the card in chat. Run on every check.
 */

const NEON: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const XENON: string = UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
const LATER: ModelOp = { kind: "user", priority: "later" };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
/** `agy` asks for leave to run a call. */
const ASK: ModelOp = { kind: "ask", ask: "leave" };

const OPENER_REGRESSIONS: readonly Regression[] = [
  {
    name: "a message behind an effort change, with another steered over it and a card opened late, reaches agy",
    ops: [
      { kind: "slow_open", isSlow: true },
      USER,
      { kind: "initialize" },
      { kind: "effort", level: "low" },
      USER,
      USER,
      END_TURN,
      END_TURN,
      ASK,
      DELIVER,
      { kind: "answer", pick: 0, isAllowed: false },
    ],
    flags: { model: NEON, effort: "low" },
  },
  {
    name: "seed 1141072416: a message sent later while agy asks waits for the card, and reaches agy",
    ops: [
      { kind: "control", subtype: "mcp_reconnect" },
      ASK,
      LATER,
      USER,
      DELIVER,
      { kind: "send_now", pick: 1_816_013_091 },
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "seed -1282484260: the same after Desktop's initialize",
    ops: [{ kind: "initialize" }, ASK, LATER, USER, DELIVER, { kind: "send_now", pick: 988_104_299 }],
    flags: { model: NEON, effort: "low" },
  },
  {
    name: "seed -65263938: the same after a turn with a steer, agy asking once it finished",
    ops: [USER, USER, END_TURN, ASK, LATER, USER, DELIVER, { kind: "send_now", pick: 818_250_413 }],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "seed -685282721: the same after a model change, on a session launched with a model agy does not offer",
    ops: [
      USER,
      { kind: "set_model", isOffered: true, pick: 0 },
      ASK,
      LATER,
      USER,
      DELIVER,
      { kind: "send_now", pick: 295_932_778 },
    ],
    flags: { model: UNOFFERED_MODEL, effort: undefined },
  },
  {
    name: "seed -1098086430: the same after a message sent later finished its turn",
    ops: [LATER, END_TURN, ASK, LATER, USER, DELIVER, { kind: "send_now", pick: 327_469_951 }],
    flags: { model: NEON, effort: "low" },
  },
  {
    name: "seed 1639332840: the same with Send now pressed before agy's news is read, and a request sent again",
    ops: [
      { kind: "initialize" },
      ASK,
      LATER,
      USER,
      { kind: "send_now", pick: 171_296_481 },
      DELIVER,
      { kind: "control_again", pick: 326_034_093 },
    ],
    flags: { model: NEON, effort: "low" },
  },
  {
    name: "seeds -2098042166, 1306453483, 1676950714: messages sent later behind a card and a mode change all run",
    // The mode change waits behind the first, which waits for the card; once the input closes the card is refused.
    ops: [{ kind: "initialize" }, ASK, LATER, { kind: "mode", mode: "default" }, LATER],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "seed 1607875253: the same after a turn and a model change, launched with a model agy does not offer",
    ops: [
      USER,
      { kind: "set_model", isOffered: true, pick: 0 },
      ASK,
      LATER,
      { kind: "mode", mode: "default" },
      LATER,
    ],
    flags: { model: XENON, effort: "low" },
  },
  {
    name: "seeds 463375660, -1653304439: a message the runner took, as agy asks, waits for the card and reaches agy",
    // It waited for a mode change when `agy` asked; the message typed after it answers the card in chat.
    ops: [
      USER,
      { kind: "slow_open", isSlow: true },
      END_TURN,
      { kind: "mode", mode: "default" },
      USER,
      ASK,
      END_TURN,
      USER,
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "seed 2009189328: a drain behind a message waiting for a card, withdrawn while agy works, is answered",
    ops: [
      { kind: "initialize" },
      ASK,
      LATER,
      { kind: "drain", canInterrupt: false },
      { kind: "update", update: "tool_call" },
      { kind: "cancel_message", pick: 0 },
    ],
    flags: { model: NEON, effort: undefined },
  },
];

export { OPENER_REGRESSIONS };
