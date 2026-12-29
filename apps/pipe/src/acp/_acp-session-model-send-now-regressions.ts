import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { DELIVER, END_TURN, LATER, SLOW_OPEN, STOP, USER } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/* Sequences with a Send now that showed a defect, kept after the fix and run on every check, as `REGRESSIONS` are. */

/**
 * The message Send now moves goes ahead of the messages waiting before it, which an exception excuses; nothing else
 * may break an invariant.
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
      { kind: "exit" },
    ],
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
      { kind: "exit" },
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
  },
  {
    name: "Send now while agy is opened again to be given a lost turn's prompt stops that turn",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "exit" },
      { kind: "send_now", pick: 0 },
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
  },
  {
    name: "a steer agy refused after Send now stopped its turn joins the next turn, and holds no message out of it",
    ops: [USER, USER, LATER, { kind: "send_now", pick: 0 }, { kind: "finish", end: "failed" }, USER],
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
  },
  {
    name: "Send now behind a mode change, as the message sent before it opens agy, stops that message's turn as it starts",
    ops: [SLOW_OPEN, USER, { kind: "mode", mode: "default" }, USER, { kind: "send_now", pick: 0 }],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now on a message sent later, which opened its turn once a message typed after it closed the card, is too late",
    ops: [
      { kind: "control", subtype: "mcp_reconnect" },
      { kind: "ask", ask: "leave" },
      LATER,
      USER,
      DELIVER,
      { kind: "send_now", pick: 1_816_013_091 },
    ],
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
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
      { kind: "exit" },
    ],
  },
  {
    name: "Send now on an opening message agy refused, while agy is opened again to be given it, is too late",
    ops: [
      SLOW_OPEN,
      { kind: "initialize" },
      END_TURN,
      { kind: "ask", ask: "leave" },
      LATER,
      USER,
      { kind: "exit" },
      { kind: "send_now", pick: 2_147_483_647 },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
      { kind: "ask", ask: "leave" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now on a message sent after an effort change agy has not been sent never moves it past that change",
    ops: [SLOW_OPEN, USER, { kind: "effort", level: "high" }, USER, { kind: "send_now", pick: 0 }],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now on a message sent later, a failed turn and a message after it: each answer says what happened",
    ops: [USER, USER, LATER, { kind: "send_now", pick: 0 }, { kind: "finish", end: "failed" }, USER],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "Send now on a steer agy refused while it waited on a question, held in the turn, moves it next",
    // `too_late` would leave the person's next message stuck behind a question they never saw.
    ops: [LATER, { kind: "ask", ask: "leave", isUnread: true }, USER, DELIVER, { kind: "send_now", pick: 0 }],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
      { kind: "exit" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
      { kind: "exit" },
    ],
  },
  {
    name: "Send now on a message behind another, after a Stop cancelled a turn agy began itself, is too late and the other runs first",
    // Seed -170403989: a Stop during a turn `agy` began itself left the messages waiting to run.
    ops: [
      { kind: "initialize" },
      { kind: "update", update: "tool_call" },
      { kind: "ask", ask: "leave", isUnread: false },
      LATER,
      LATER,
      STOP,
      { kind: "mode", mode: "default" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
      { kind: "exit" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
  },
];

export { SEND_NOW_REGRESSIONS };
