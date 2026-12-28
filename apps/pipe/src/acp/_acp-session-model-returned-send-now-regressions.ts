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
const EXIT: ModelOp = { kind: "exit" };
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const SEND_NOW: ModelOp = { kind: "send_now", pick: 0 };
const ON_NEON: Regression["flags"] = { model: NEON_NAME, effort: undefined };
/** The turn of a message given again ends with no result as its `agy` exits, and a request then opens the next `agy`. */
const OVER_AS_REQUEST_OPENS: readonly ModelOp[] = [
  USER,
  READ,
  USER,
  EXIT,
  USER,
  { kind: "initialize" },
  SLOW_OPEN,
  EXIT,
];

/**
 * Send now on a message behind others given back, each holding every invariant. In the fifth, `agy` failed a turn
 * holding two messages with a card still open, and the second message was steered back into that failed turn, which
 * then ended as a success; it opens the next turn, and the failed one ends as failed. The five before the last are of
 * turns that ended with no result, their message given again behind the next one's, or ahead of it in the tenth: the
 * turn that is open is then the next one, and the one before owes no stop. In the last, the message was given in the
 * prompt of the very turn it was to stop.
 */
const RETURNED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    // Seed -619980328.
    name: "a failed steer returns ahead of a message waiting for the original mode",
    flags: { model: UNOFFERED_MODEL, effort: undefined },
    ops: [
      { kind: "set_model", isOffered: true, pick: 0 },
      USER,
      USER,
      { kind: "interrupt" },
      USER,
      { kind: "mode", mode: "default" },
      USER,
      SEND_NOW,
      FAILED,
    ],
  },
  {
    // Seed 1951888016.
    name: "a cancelled unread steer returns ahead of a deferred message before a mode change",
    flags: ON_NEON,
    ops: [
      USER,
      READ,
      USER,
      LATER,
      { kind: "control", subtype: "set_permission_mode" },
      USER,
      SEND_NOW,
      CANCELLED,
    ],
  },
  {
    // Seed -954969066.
    name: "the last steer at exit returns before a waiting message under the old settings",
    flags: ON_NEON,
    ops: [
      LATER,
      USER,
      USER,
      USER,
      { kind: "interrupt" },
      USER,
      { kind: "mode", mode: "default" },
      USER,
      SEND_NOW,
      EXIT,
    ],
  },
  {
    name:
      "Send now goes ahead of a message agy exited holding, while it is given again to an agy still opening " +
      "(seed -1402126781, shrunk)",
    ops: [USER, SLOW_OPEN, READ, USER, EXIT, USER, SEND_NOW],
  },
  {
    name:
      "Send now is too late for a message given again joined to the running turn's own, which agy then fails unread " +
      "(seed 385634205, shrunk)",
    ops: [USER, READ, USER, USER, EXIT, SEND_NOW, FAILED],
  },
  {
    name:
      "Send now is too late for a message joined to one agy exited holding, both given again as agy is opened again " +
      "(seed 261945732, shrunk)",
    ops: [USER, SLOW_OPEN, READ, USER, USER, CANCELLED, EXIT, SEND_NOW],
  },
  {
    name:
      "Send now while agy is opened again for a lost turn has nothing to stop once no agy opens " +
      "(seed 1434957108, shrunk)",
    ops: [USER, SLOW_OPEN, READ, USER, CANCELLED, USER, EXIT, SEND_NOW, EXIT],
  },
  {
    name: "a message of a turn agy failed, given again once its card closes, opens the next turn, which Send now stops",
    ops: [
      USER,
      USER,
      LATER,
      { kind: "ask", ask: "leave", isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "ask", ask: "leave", isUnread: false },
      FAILED,
      SEND_NOW,
    ],
    flags: ON_NEON,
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
    flags: ON_NEON,
  },
  {
    name: "Send now on a message agy failed, then ran joined behind the one sent now, is too_late, rightly",
    ops: [USER, READ, USER, EXIT, LATER, SEND_NOW, FAILED, END_TURN, { kind: "send_now", pick: 1 }],
    flags: ON_NEON,
  },
  {
    name: "Send now while the message moved before it waits for agy to open: that one goes first, and is stopped",
    ops: [USER, READ, USER, CANCELLED, LATER, SEND_NOW, SLOW_OPEN, EXIT, USER, SEND_NOW],
    flags: ON_NEON,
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
      { kind: "ask", ask: "leave", isUnread: true },
      { kind: "withdraw", pick: 0 },
      { kind: "ask", ask: "leave", isUnread: false },
      FAILED,
      SEND_NOW,
    ],
    flags: ON_NEON,
  },
  {
    name: "Send now on the message of a turn over with no result, while a request opens agy: it goes first",
    ops: [...OVER_AS_REQUEST_OPENS, USER, { kind: "send_now", pick: 2 }],
    flags: ON_NEON,
  },
  {
    name:
      "Send now on a message given back, while the one sent now before it waits for agy to open: that turn is stopped, " +
      "and the message is not joined to it (seed 732007605, shrunk)",
    ops: [
      USER,
      READ,
      USER,
      { kind: "initialize" },
      SLOW_OPEN,
      EXIT,
      USER,
      SEND_NOW,
      EXIT,
      { kind: "send_now", pick: 1 },
    ],
    flags: ON_NEON,
  },
];

/**
 * Turns ended so too, but in each the message Send now moved goes ahead of one sent before it that `agy` was never
 * given, which an exception excuses; nothing else may break an invariant. The third to the fifth are pressed as the runner
 * serves a request between the two turns, and the first turn's message is withdrawn in two of them. In the last, Send now is rightly `too_late` on
 * a message `agy` had been given again joined behind the one Send now moved, in a prompt `agy` failed: it was answered
 * with that one, and does not wait again as a refused steer does.
 */
const EXCUSED_RETURNED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "Send now while the next message waits for agy to open owes no stop to the turn before, over with no result",
    ops: [USER, READ, USER, CANCELLED, USER, SLOW_OPEN, EXIT, USER, SEND_NOW, EXIT],
    flags: ON_NEON,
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
    flags: ON_NEON,
  },
  {
    name: "Send now while a request opens agy, between a turn over with no result and the next message, owes no stop",
    ops: [...OVER_AS_REQUEST_OPENS, LATER, SEND_NOW],
    flags: ON_NEON,
  },
  {
    name: "the same, the message of the turn that is over withdrawn after the press",
    ops: [...OVER_AS_REQUEST_OPENS, LATER, SEND_NOW, { kind: "cancel_message", pick: 1 }],
    flags: ON_NEON,
  },
  {
    name: "the same, the message of the turn that is over withdrawn before the press",
    ops: [...OVER_AS_REQUEST_OPENS, LATER, { kind: "cancel_message", pick: 1 }, SEND_NOW],
    flags: ON_NEON,
  },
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
    flags: ON_NEON,
  },
];

export { EXCUSED_RETURNED_SEND_NOW_REGRESSIONS, RETURNED_SEND_NOW_REGRESSIONS };
