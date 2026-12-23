import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const DELIVER: ModelOp = { kind: "deliver" };
const READ: ModelOp = { kind: "read", isCut: false };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const CANCELLED: ModelOp = { kind: "finish", end: "cancelled" };
const FAILED: ModelOp = { kind: "finish", end: "failed" };
const EXIT: ModelOp = { kind: "exit", isPromptFirst: false };
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };
const STEER_DONE: Regression["flags"] = {
  model: NEON_NAME,
  effort: undefined,
  isLostCopyRead: false,
  agentVariant: "steer_done",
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
 * its message given again behind this one's, and the checker still followed that turn (seed -851064012). The last seven
 * are of turns that ended so too. `too_late` was right on the message given again, which `agy` ran joined behind the
 * one Send now had moved: the checker judged it by the prompt before, its own, which `agy` had failed. The next three
 * are pressed while the next message waits for an `agy` being opened, the turn before it over. The checker took that
 * turn for the open one, owed a stop, or the next message's turn for a part of it, and so its message, stopped as it
 * may be, for one that went ahead. The two after them are pressed before that, as the runner serves a request between
 * the two turns: only the first one's message, waiting again, shows that nothing of it is left to stop. In the last,
 * Send now stopped the turn when `agy` ran nothing of it any more, and its message went again behind the one moved:
 * neither this checker nor the flow checker counted that stop. Each holds every invariant.
 */
const RETURNED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "Send now behind a shown steer refused at the door and given again is answered too_late, rightly",
    ops: [USER, USER, END_TURN, USER, FAILED, { kind: "mode", mode: "default" }, USER, SEND_NOW],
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
      SEND_NOW,
    ],
    flags: { model: NEON_NAME, effort: "low", isLostCopyRead: false, agentVariant: "steer_done" },
  },
  {
    name: "Send now goes ahead of a message given back twice, a steer shown as it was given lost with it and not joined",
    ops: [USER, { kind: "read", isCut: true }, USER, EXIT, SLOW_OPEN, USER, EXIT, LATER, SEND_NOW],
    flags: STEER_DONE,
  },
  {
    name: "Send now stops a turn agy runs nothing of any more, its refusal of the steer given again not read yet",
    ops: [
      USER,
      USER,
      LATER,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      FAILED,
      SEND_NOW,
    ],
    flags: { model: NEON_NAME, effort: undefined, isLostCopyRead: false, agentVariant: "steer_done" },
  },
  {
    name: "Send now on the message that opened the turn, agy having failed it, is too_late: the turn before gave its own back",
    ops: [
      USER,
      READ,
      USER,
      LATER,
      USER,
      EXIT,
      { kind: "send_now", pick: 1 },
      CANCELLED,
      FAILED,
      { kind: "send_now", pick: 1 },
    ],
    flags: { model: NEON_NAME, effort: undefined, isLostCopyRead: false, agentVariant: "queue" },
  },
  {
    name: "Send now on a message agy failed, then ran joined behind the one sent now, is too_late, rightly",
    ops: [USER, READ, USER, EXIT, LATER, SEND_NOW, FAILED, END_TURN, { kind: "send_now", pick: 1 }],
    flags: STEER_DONE,
  },
  {
    name: "Send now while the next message waits for agy to open owes no stop to the turn before, over with no result",
    ops: [USER, READ, USER, CANCELLED, USER, SLOW_OPEN, EXIT, USER, SEND_NOW, EXIT],
    flags: STEER_DONE,
  },
  {
    name: "the same after a Stop, the turn before giving its message to the same agy again",
    ops: [
      USER,
      READ,
      USER,
      EXIT,
      { kind: "interrupt" },
      CANCELLED,
      USER,
      LATER,
      SLOW_OPEN,
      EXIT,
      SEND_NOW,
      DELIVER,
    ],
    flags: { ...STEER_DONE, agentVariant: "steer_cancelled" },
  },
  {
    name: "Send now while the message moved before it waits for agy to open: that one goes first, and is stopped",
    ops: [USER, READ, USER, CANCELLED, LATER, SEND_NOW, SLOW_OPEN, EXIT, USER, SEND_NOW],
    flags: STEER_DONE,
  },
  {
    name: "Send now while a request opens agy, between a turn over with no result and the next message, owes no stop",
    ops: [USER, READ, USER, EXIT, USER, { kind: "initialize" }, SLOW_OPEN, EXIT, LATER, SEND_NOW],
    flags: STEER_DONE,
  },
  {
    name: "the same while agy, which ended that turn itself, is slow to change its model",
    ops: [
      USER,
      READ,
      USER,
      EXIT,
      SLOW_OPEN,
      { kind: "set_model", isOffered: true, pick: 1 },
      { kind: "effort", level: "high" },
      { kind: "set_model", isOffered: true, pick: 0 },
      LATER,
      CANCELLED,
      SEND_NOW,
    ],
    flags: STEER_DONE,
  },
  {
    name: "a message given again, its turn stopped by Send now with agy running nothing, goes again behind the one moved",
    ops: [
      USER,
      READ,
      USER,
      EXIT,
      USER,
      LATER,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      FAILED,
      SEND_NOW,
    ],
    flags: STEER_DONE,
  },
];

/**
 * Send now rightly `too_late` on a message `agy` had been given again joined behind the one Send now moved, in a prompt
 * `agy` failed: it was answered with that one, and does not wait again as a refused steer does. The message Send now
 * moved went ahead of one waiting before it, which an exception excuses; nothing else may break an invariant.
 */
const EXCUSED_RETURNED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "Send now on a message joined behind the one sent now, in a prompt agy failed, is too_late, rightly",
    ops: [
      USER,
      READ,
      USER,
      EXIT,
      USER,
      LATER,
      CANCELLED,
      USER,
      SEND_NOW,
      FAILED,
      FAILED,
      END_TURN,
      { kind: "send_now", pick: 3 },
    ],
    flags: { ...STEER_DONE, agentVariant: "queue" },
  },
];

export { EXCUSED_RETURNED_SEND_NOW_REGRESSIONS, RETURNED_SEND_NOW_REGRESSIONS };
