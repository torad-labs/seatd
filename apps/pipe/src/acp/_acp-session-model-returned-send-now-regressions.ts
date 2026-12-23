import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const EXIT: ModelOp = { kind: "exit", isPromptFirst: false };
/** The sequence whose lost steer Desktop was shown as it was given. */
const SHOWN_STEER_LOST: Regression = {
  name: "Send now goes ahead of a message given back twice, a steer shown as it was given lost with it and not joined",
  ops: [
    USER,
    { kind: "read", isCut: true },
    USER,
    EXIT,
    { kind: "slow_open", isSlow: true },
    USER,
    EXIT,
    LATER,
    { kind: "send_now", pick: 0 },
  ],
  flags: { model: NEON_NAME, effort: undefined, isLostCopyRead: false, agentVariant: "steer_done" },
};

/**
 * Send now answered `too_late` on a message behind a steer `agy` had been shown, then refused at the door, which waited
 * again and ran first: the answer was right. The checker took any message once shown as taken, and, checking before the
 * steer was given again, could not yet know it would be, so it said the pressed message was the next to run (hosted
 * seeds -1417281614 and 828408210). The last: Send now rightly `applied` on a message sent while `agy` was opened again
 * for one given back unread, lost once more with a steer over it. The checker asked for that steer to be joined behind
 * the moved message too, though Desktop was shown it as it was given, so it is not given again (seed -696674460). And
 * Send now rightly `applied` in a turn whose prompts `agy` had finished, failed and turned away: the stop it sent found
 * nothing running, and the checker took that for no stop at all (seed 1762143472). And Send now rightly `too_late` on
 * the message that opened the running turn, whose prompt `agy` had failed: the turn before it had ended with no result,
 * its message given again behind this one's, and the checker still followed that turn (seed -851064012). Each holds
 * every invariant.
 */
const RETURNED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "Send now behind a shown steer refused at the door and given again is answered too_late, rightly",
    ops: [
      USER,
      USER,
      END_TURN,
      USER,
      { kind: "finish", end: "failed" },
      { kind: "mode", mode: "default" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: "low", isLostCopyRead: false, agentVariant: "queue" },
  },
  {
    name: "the same with the steer refused while a card is unread, and the pressed message sent later",
    ops: [
      USER,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      USER,
      DELIVER,
      { kind: "mode", mode: "default" },
      LATER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: "low", isLostCopyRead: false, agentVariant: "steer_done" },
  },
  SHOWN_STEER_LOST,
  {
    name: "Send now stops a turn agy runs nothing of any more, its refusal of the steer given again not read yet",
    ops: [
      USER,
      USER,
      LATER,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      { kind: "finish", end: "failed" },
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: undefined, isLostCopyRead: false, agentVariant: "steer_done" },
  },
  {
    name: "Send now on the message that opened the turn, agy having failed it, is too_late: the turn before gave its own back",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      LATER,
      USER,
      EXIT,
      { kind: "send_now", pick: 1 },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "failed" },
      { kind: "send_now", pick: 1 },
    ],
    flags: { model: NEON_NAME, effort: undefined, isLostCopyRead: false, agentVariant: "queue" },
  },
];

export { RETURNED_SEND_NOW_REGRESSIONS, SHOWN_STEER_LOST };
