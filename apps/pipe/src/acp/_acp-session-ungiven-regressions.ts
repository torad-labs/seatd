import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Messages sent into a turn that ends before `agy` is given them: in the model, the fourth on
 * (`_acp-model-launch.ts`). Each is still to give, whether Desktop was shown it as it was sent or not, and was never
 * let go of by that `agy`.
 */

const UNGIVEN_REGRESSIONS: readonly Regression[] = [
  {
    name: "a message sent while a tool runs, before any read was seen, is the next turn when the tool's is stopped",
    ops: [
      { kind: "user" },
      { kind: "update", update: "tool_call" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name: "a message never given in its turn, then cancelled unread in its own, is answered by that turn's result",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name: "messages shown as they were sent and never given run next, and are the next agy's from then on",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "exit" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name: "a message shown as it was sent, whose turn agy failed before it was given it, is given again once",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "failed" },
      { kind: "exit" },
    ],
  },
  {
    name:
      "messages agy was never given run next, though no read of agy's can be seen " +
      "(seeds 563432739, 104872771 and -279785109, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a steer agy was lost before it was given joins the turn that goes on in the next agy, ahead of one sent since " +
      "(seeds -382671685 and 1018116692, shrunk)",
    ops: [
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "exit" },
      { kind: "send_now", pick: 0 },
      { kind: "user" },
    ],
  },
  {
    name: "a message typed once the next agy is open goes behind the steer the lost agy was never given",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      { kind: "user" },
      { kind: "exit" },
      { kind: "user" },
    ],
  },
  {
    name: "a message agy was never given waits behind a change of mode, and is no message agy took in the turn before it",
    ops: [
      { kind: "user" },
      { kind: "user", priority: "later" },
      { kind: "initialize" },
      { kind: "user" },
      { kind: "user" },
      { kind: "mode", mode: "default" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "cancelled" },
    ],
  },
  {
    name:
      "a message shown as it was first sent, refused, then lost before it was given, is the next agy's as it is given " +
      "(seeds -48330607, -156967750 and -412348687, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "failed" },
      { kind: "exit" },
      { kind: "exit" },
    ],
  },
  {
    name: "with no read of agy's to be seen, a message it was never given and then was is agy's when it is given",
    ops: [
      { kind: "user" },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "failed" },
      { kind: "exit" },
      { kind: "finish", end: "cancelled" },
    ],
  },
];

export { UNGIVEN_REGRESSIONS };
