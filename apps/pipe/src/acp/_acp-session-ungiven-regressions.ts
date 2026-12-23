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
    name: "a message never given in its turn, then cancelled unread once in its own, is given to that agy once more",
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
    name: "messages shown as they were sent and never given are given together, and are the next agy's from then on",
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
];

export { UNGIVEN_REGRESSIONS };
