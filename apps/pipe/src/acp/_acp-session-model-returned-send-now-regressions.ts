import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const EXIT: ModelOp = { kind: "exit" };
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
  flags: { model: NEON_NAME, effort: undefined },
};

/**
 * Send now on a message behind others given back. The first: rightly `applied` on a message sent while `agy` was opened
 * again for one given back unread, lost once more with a steer over it, which Desktop was shown as it was given and so
 * is not given again (seed -696674460). The second: `agy` failed a turn holding two messages with a card still open,
 * and the second message was steered back into that failed turn, which then ended as a success; it opens the next
 * turn, and the failed one ends as failed. Each holds every invariant.
 */
const RETURNED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  SHOWN_STEER_LOST,
  {
    name:
      "Send now goes ahead of a message agy exited holding, while it is given again to an agy still opening " +
      "(seed -1402126781, shrunk)",
    ops: [
      USER,
      { kind: "slow_open", isSlow: true },
      { kind: "read", isCut: false },
      USER,
      EXIT,
      USER,
      { kind: "send_now", pick: 0 },
    ],
  },
  {
    name:
      "Send now is too late for a message given again joined to the running turn's own, which agy then fails unread " +
      "(seed 385634205, shrunk)",
    ops: [
      USER,
      { kind: "read", isCut: false },
      USER,
      USER,
      EXIT,
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "failed" },
    ],
  },
  {
    name:
      "Send now is too late for a message joined to one agy exited holding, both given again as agy is opened again " +
      "(seed 261945732, shrunk)",
    ops: [
      USER,
      { kind: "slow_open", isSlow: true },
      { kind: "read", isCut: false },
      USER,
      USER,
      { kind: "finish", end: "cancelled" },
      EXIT,
      { kind: "send_now", pick: 0 },
    ],
  },
  {
    name:
      "Send now while agy is opened again for a lost turn has nothing to stop once no agy opens " +
      "(seed 1434957108, shrunk)",
    ops: [
      USER,
      { kind: "slow_open", isSlow: true },
      { kind: "read", isCut: false },
      USER,
      { kind: "finish", end: "cancelled" },
      USER,
      EXIT,
      { kind: "send_now", pick: 0 },
      EXIT,
    ],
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
      { kind: "finish", end: "failed" },
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

export { RETURNED_SEND_NOW_REGRESSIONS };
