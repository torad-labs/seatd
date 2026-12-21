import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
/** A message sent "later", which waits unsteered for the running turn's end. */
const LATER: ModelOp = { kind: "user", priority: "later" };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };

/**
 * Send now answered `too_late` on a message behind a steer `agy` had been shown, then refused at the door, which waited
 * again and ran first: the answer was right. The checker took any message once shown as taken, and, checking before the
 * steer was given again, could not yet know it would be, so it said the pressed message was the next to run (hosted
 * seeds -1417281614 and 828408210). Each holds every invariant.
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
];

export { RETURNED_SEND_NOW_REGRESSIONS };
