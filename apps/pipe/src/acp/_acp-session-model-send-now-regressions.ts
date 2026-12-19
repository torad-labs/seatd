import { DEFAULT_FLAGS, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/* Sequences with a Send now that showed a defect, kept after the fix and run on every check, as `REGRESSIONS` are. */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
/** `agy` holds its opens and changes of settings until delivered, and the person presses Stop. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const STOP: ModelOp = { kind: "interrupt" };
const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };

/**
 * Sequences with a Send now that showed a defect, run on every check. The message Send now moves goes ahead of the
 * messages waiting before it, which an exception excuses; nothing else may break an invariant. The first one: Send now
 * moved a message past a mode change sent after it, and the message whose turn was opening `agy` then yielded to it,
 * past that change and behind a message sent after it. The third: a steer `agy` refused after a Stop waited for its
 * stopped answer behind a message sent now after the Stop, and held a later message out of that message's turn. The
 * last: the stop Send now owed, kept while the message waited for a mode change, fell on the turn of the message sent
 * before that change, which `agy` then lost and the session told Desktop was stopped instead of giving it again. The
 * sixth: Send now moved a message past one sent before a mode change it waited for. The seventh: Send now read no turn
 * in progress while `agy` was opened again to be given a lost turn's prompt, which a Stop counts, and answered
 * `applied` while stopping nothing. The eighth (hosted seeds -619005974, -115357261 and 1594614752): a steer `agy`
 * refused after Send now stopped its turn went back in the queue and held a message typed during the next turn out of
 * it, until the refused one had a turn of its own. The ninth (seed -1727828004): Send now on that refused steer was
 * right, and the checker, which took the message as given at its first try, said a waiting message went ahead of it.
 * The tenth (seeds 2048233306, 875441550, -2110606834 and -1943763133): Send now on a message behind a mode change,
 * while the message sent before that change opened `agy`, was `applied` and stopped nothing, where a moment later it
 * stops the turn at once. The eleventh (seeds 1141072416, -1282484260, -65263938, -685282721, -1098086430 and
 * 1639332840): `agy` refused a turn's opening message after a steer was sent, which the session then dropped (#89),
 * and the checker took the dropped message for one waiting to be given again, so Send now's `too_late` on it was
 * called wrong; the message now waits for the card that made `agy` refuse it. The twelfth (seed 2076434425): that
 * stop was made as the taken message's turn started, `agy` was then lost
 * holding it, and the turn's result said stopped, which the stop ledger heard only from a Send now pressed while a
 * turn was open; on main that stop was not made at all (seed 1737689556, the same with no effort chosen). The thirteenth (seed 638058072): `too_late` on a turn's opening message `agy` refused, pressed while
 * `agy` was opened again to be given it as that turn, was right, and the checker took the message as waiting. The
 * fourteenth (seed 1859081042): the message on its way as Send now was pressed, given while `agy` asked, was refused at
 * the door and answered as failed, which the checker took for work that went ahead of the moved message. The
 * fifteenth: Send now moved a message past an effort change sent before it that `agy` had not been sent yet. The
 * sixteenth is the eighth with an effort chosen at launch, kept so each answer stays true to what happened. The
 * seventeenth: a steer `agy` refused while it waited on a question the translator had not read yet waits in the turn
 * until the question is answered; Send now on it is `applied` and stops the turn, where `too_late` would leave the
 * person's next message stuck behind a question they never saw. The eighteenth (seed -170403989): a Stop while a
 * turn `agy` began itself ran cancelled that turn and left the waiting messages to run; the checker took a waiting
 * message for settled by the Stop and called the `too_late` on a later message, rightly behind it, wrong.
 */
const SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "Send now on a message sent before a mode change, while agy opens: the others keep the order they were sent in",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "mode", mode: "default" },
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now while a turn runs, and agy ends holding that turn's prompt: the stopped turn's result tells Desktop",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "send_now", pick: 1 },
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "send_now", pick: 2 },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a steer agy refused after a Stop is answered as stopped before the turn of a message sent now after the Stop",
    ops: [
      { kind: "user" },
      { kind: "user" },
      STOP,
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "failed" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now on a message behind a mode change stops the turn it was pressed in, not the next message's turn",
    ops: [
      { kind: "user" },
      STOP,
      { kind: "user" },
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      { kind: "exit", isPromptFirst: false },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now on a message held only by a mode change agy has not answered stops the turn it was pressed in",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "end_turn" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now on a message behind a mode change and a message sent before it is too late, and moves nothing",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "mode", mode: "plan" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now while agy is opened again to be given a lost turn's prompt stops that turn",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: true },
      { kind: "send_now", pick: 0 },
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a steer agy refused after Send now stopped its turn joins the next turn, and holds no message out of it",
    ops: [USER, USER, LATER, { kind: "send_now", pick: 0 }, { kind: "finish", end: "failed" }, USER],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now on a steer agy refused, waiting to be given again, moves it ahead of the messages after it",
    ops: [
      LATER,
      USER,
      LATER,
      { kind: "send_now", pick: 0 },
      USER,
      { kind: "finish", end: "failed" },
      { kind: "send_now", pick: 299_449_350 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now behind a mode change, as the message sent before it opens agy, stops that message's turn as it starts",
    ops: [SLOW_OPEN, USER, { kind: "mode", mode: "default" }, USER, { kind: "send_now", pick: 0 }],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now on a message sent later, which opened its turn once a message typed after it closed the card, is too late",
    ops: [
      { kind: "control", subtype: "mcp_reconnect" },
      { kind: "ask", method: "session/request_permission", isIdReused: false },
      LATER,
      USER,
      DELIVER,
      { kind: "send_now", pick: 1_816_013_091 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now as the message before it opens agy, which agy then loses: its stopped turn's result tells Desktop",
    ops: [
      SLOW_OPEN,
      USER,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "send_now", pick: 0 },
      END_TURN,
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now as the message before it opens agy stops that message's turn as it starts, with no effort chosen",
    ops: [
      SLOW_OPEN,
      USER,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "slow_open", isSlow: false },
      { kind: "send_now", pick: 0 },
      END_TURN,
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now on an opening message agy refused, while agy is opened again to be given it, is too late",
    ops: [
      SLOW_OPEN,
      { kind: "initialize" },
      END_TURN,
      { kind: "ask", method: "session/request_permission", isIdReused: false },
      LATER,
      USER,
      { kind: "exit", isPromptFirst: false },
      { kind: "send_now", pick: 2_147_483_647 },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now as the message before it waits on a mode change, which agy then refuses as it asks, moves it first",
    ops: [
      SLOW_OPEN,
      USER,
      END_TURN,
      END_TURN,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "mode", mode: "default" },
      LATER,
      { kind: "send_now", pick: 0 },
      { kind: "ask", method: "session/request_permission", isIdReused: true },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now on a message sent after an effort change agy has not been sent never moves it past that change",
    ops: [SLOW_OPEN, USER, { kind: "effort", level: "high" }, USER, { kind: "send_now", pick: 0 }],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now on a message sent later, a failed turn and a message after it: each answer says what happened",
    ops: [USER, USER, LATER, { kind: "send_now", pick: 0 }, { kind: "finish", end: "failed" }, USER],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now on a steer agy refused while it waited on a question, held in the turn, moves it next",
    ops: [
      LATER,
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      USER,
      DELIVER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now behind a mode change sent after a Stop leaves the message before it to run, given again once agy loses it",
    // Seed 1842747408, from main's sweep: answered `applied`, the message before it was lost and reported stopped.
    ops: [
      USER,
      STOP,
      USER,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "send_now", pick: 0 },
      END_TURN,
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "Send now as the message before it is given to an agy already gone stops that message's turn all the same",
    // Seed 841997077: the stop made with no `agy` to hear it, which the stop ledger heard only from a cancel.
    ops: [
      { kind: "initialize" },
      SLOW_OPEN,
      { kind: "control", subtype: "mcp_set_servers" },
      USER,
      USER,
      { kind: "send_now", pick: 0 },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now on a message behind another, after a Stop cancelled a turn agy began itself, is too late and the other runs first",
    // Seed -170403989: a Stop during a turn `agy` began itself left the messages waiting to run.
    ops: [
      { kind: "initialize" },
      { kind: "update", update: "tool_call" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: false },
      LATER,
      LATER,
      STOP,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name:
      "Send now on a message whose turn's agy exited answers `applied` and stops the held reopening with the Stop it " +
      "marked, so the moved message rides joined behind it",
    // Seeds 984572872 and -651303375: the shown turn's `agy` was lost and reopened slowly, and the press moved the
    // pressed message ahead of what it had joined behind.
    ops: [
      USER,
      { kind: "read", isCut: false },
      SLOW_OPEN,
      USER,
      { kind: "finish", end: "cancelled" },
      { kind: "exit", isPromptFirst: false },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { ...DEFAULT_FLAGS, agentVariant: "steer_done" },
  },
];

export { SEND_NOW_REGRESSIONS };
