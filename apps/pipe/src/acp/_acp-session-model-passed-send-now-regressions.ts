import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Send now answered `applied` on a message still to be decided, then passed by one that waited behind it. During a turn
 * `agy` begins itself the runner takes no message whose hooks, or the mode change they wait for, are still to decide
 * it, and it took the next one that was admitted in its place: the one mode change let the waiting messages in one by
 * one, in the order sent, and the runner took the first before the one Send now had moved ahead of it. The second: Send
 * now rightly `too_late` behind a message on its way to `agy` that Desktop asked to withdraw too late, answered
 * `cancelled: false`, which still runs before a change the pressed message may not pass. The checker took it for
 * withdrawn. The third: rightly `applied` on a message sent while `agy` was opened again for one given back unread, lost
 * once more with a steer it was never given, which joins the moved message's turn. The last: a message `agy` let go of
 * unread went to the front of the queue whenever another waited behind it, ahead of a mode change and of the message
 * Send now had moved, and ran to its end first, unstopped. In each, the message Send now moved goes ahead of those
 * waiting before it, which an exception excuses; nothing else may break an invariant. Run on every check.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
const LATER: ModelOp = { kind: "user", priority: "later" };
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const EXIT: ModelOp = { kind: "exit" };
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };

const PASSED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "no message goes ahead of the one Send now moved during a turn agy began itself, as the mode both wait for is in",
    // Seed -1421520910.
    ops: [
      { kind: "mode", mode: "default" },
      USER,
      SLOW_OPEN,
      END_TURN,
      { kind: "control_again", pick: 0 },
      USER,
      { kind: "interrupt" },
      USER,
      USER,
      LATER,
      SEND_NOW,
      { kind: "update", update: "agent_message_chunk" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now behind a message whose withdrawal came too late, and a change sent after it, is answered too_late, rightly",
    // Seed -1956652579.
    ops: [
      SLOW_OPEN,
      LATER,
      USER,
      SEND_NOW,
      { kind: "cancel_message", pick: 0 },
      { kind: "set_model", isOffered: false, pick: 0 },
      LATER,
      END_TURN,
      SEND_NOW,
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now goes ahead of a message given back twice, and of a steer the agy lost with it was never given",
    // Seed -696674460.
    ops: [USER, { kind: "read", isCut: true }, USER, EXIT, SLOW_OPEN, USER, EXIT, LATER, SEND_NOW],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now goes ahead of a message agy was never given, on another it was never given, as agy is opened again",
    // Seed -1453644164.
    ops: [USER, USER, USER, USER, USER, SLOW_OPEN, EXIT, SEND_NOW],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now goes ahead of a message still waiting, in a turn stopped before agy was given it",
    // Seed 811029641.
    ops: [USER, LATER, USER, LATER, END_TURN, USER, SEND_NOW, EXIT, { kind: "finish", end: "cancelled" }],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now goes ahead of a message let go of unread as agy is opened again, a mode change and a later one waiting",
    // Seed -389343919.
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "read", isCut: false },
      USER,
      { kind: "finish", end: "cancelled" },
      EXIT,
      { kind: "mode", mode: "default" },
      LATER,
      USER,
      SEND_NOW,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

export { PASSED_SEND_NOW_REGRESSIONS };
