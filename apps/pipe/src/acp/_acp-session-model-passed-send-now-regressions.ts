import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Send now answered `applied` on a message still to be decided, then passed by one that waited behind it. During a turn
 * `agy` begins itself the runner takes no message whose hooks, or the mode change they wait for, are still to decide
 * it, and it took the next one that was admitted in its place: the one mode change let the waiting messages in one by
 * one, in the order sent, and the runner took the first before the one Send now had moved ahead of it. The moved
 * message goes ahead of those waiting before it, which an exception excuses; nothing else may break an invariant. Run on
 * every check.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };

const PASSED_SEND_NOW_REGRESSIONS: readonly Regression[] = [
  {
    name: "no message goes ahead of the one Send now moved during a turn agy began itself, as the mode both wait for is in",
    // Seed -1421520910.
    ops: [
      { kind: "mode", mode: "default" },
      USER,
      { kind: "slow_open", isSlow: true },
      { kind: "finish", end: "end_turn" },
      { kind: "control_again", pick: 0 },
      USER,
      { kind: "interrupt" },
      USER,
      USER,
      { kind: "user", priority: "later" },
      { kind: "send_now", pick: 0 },
      { kind: "update", update: "agent_message_chunk" },
    ],
    flags: { model: NEON_NAME, effort: "low", isLostCopyRead: false, agentVariant: "steer_done" },
  },
];

export { PASSED_SEND_NOW_REGRESSIONS };
