import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which a message the person sent after a change of model or effort reached `agy` before the change did,
 * so it ran with what the person had changed away from: the change waited behind the one before it, and the message
 * behind it was let go. The first two did so only on this branch before the fix, the next two on main as well. The
 * last three broke on the way to the fix, as a change kept its place until `agy` was sent it: a read of the settings
 * answered before `agy` answered the change ahead of it, a change waiting behind two being served went unanswered
 * when input closed, and a result came while `agy` still held a message steered in after the last prompt was
 * answered. The eighth is Send now on a message sent after a change still being sent: it goes ahead of what waits,
 * and the change goes ahead with it (`carryServedChanges`); the ninth, the same with three changes in flight, which
 * go ahead in their order. Each holds every invariant, run on every check as `REGRESSIONS` are.
 */

const NEON: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const TO_ARGON: ModelOp = { kind: "set_model", isOffered: true, pick: 1 };
const TO_UNOFFERED: ModelOp = { kind: "set_model", isOffered: false, pick: 0 };

const CHANGE_REGRESSIONS: readonly Regression[] = [
  {
    name: "a message sent after a switch, while agy reopens under an effort change, reaches agy after the switch",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "effort", level: "medium" },
      { kind: "exit" },
      TO_ARGON,
      USER,
      DELIVER,
      DELIVER,
      DELIVER,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name:
      "a change refused with agy and sent again under the same id, whose asking stands for the earlier change of " +
      "the setting, keeps no message behind it (seed 882724142, shrunk)",
    ops: [
      SLOW_OPEN,
      TO_UNOFFERED,
      { kind: "initialize" },
      { kind: "exit" },
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "control_again", pick: 123_768_251 },
      { kind: "exit" },
      USER,
    ],
    flags: { model: NEON, effort: "low" },
  },
  {
    name: "a message sent after a second effort change, while agy reopens under the first, reaches agy after it",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "effort", level: "low" },
      { kind: "exit" },
      { kind: "effort", level: "high" },
      USER,
      DELIVER,
      DELIVER,
      DELIVER,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "a message sent after two effort changes during a turn reaches agy after the second, as agy answers slowly",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "effort", level: "medium" },
      { kind: "effort", level: "high" },
      USER,
      DELIVER,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "a message sent after an effort change and a switch during a turn reaches agy after the switch",
    ops: [
      USER,
      SLOW_OPEN,
      { kind: "effort", level: "medium" },
      TO_ARGON,
      USER,
      DELIVER,
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "a read of the settings after an effort change sent while agy opens names the effort once agy answered it",
    ops: [SLOW_OPEN, USER, { kind: "effort", level: "high" }, { kind: "get_settings" }],
    flags: { model: NEON, effort: "medium" },
  },
  {
    name: "a change sent behind two switches agy is still being sent is answered before the session closes",
    ops: [
      SLOW_OPEN,
      USER,
      { kind: "effort", level: "low" },
      END_TURN,
      TO_UNOFFERED,
      TO_UNOFFERED,
      END_TURN,
      { kind: "exit" },
      { kind: "effort", level: "low" },
    ],
    flags: { model: NEON, effort: "low" },
  },
  {
    name: "a turn's result waits for a message steered in as the change before it reached agy",
    ops: [USER, SLOW_OPEN, { kind: "effort", level: "low" }, USER, { kind: "effort", level: "low" }, USER],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "Send now during agy's own turn moves a message ahead with the change still being sent that it follows",
    // Seed -714446488: the second effort change waits for agy to answer the first while agy works on its own turn.
    ops: [
      SLOW_OPEN,
      USER,
      END_TURN,
      END_TURN,
      { kind: "effort", level: "low" },
      { kind: "effort", level: "low" },
      { kind: "update", update: "agent_thought_chunk" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    name: "Send now during agy's own turn moves a message ahead with three changes still being sent, in their order",
    ops: [
      SLOW_OPEN,
      USER,
      END_TURN,
      END_TURN,
      { kind: "effort", level: "low" },
      { kind: "effort", level: "medium" },
      { kind: "effort", level: "high" },
      { kind: "update", update: "agent_thought_chunk" },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON, effort: undefined },
  },
  {
    // ACP_MODEL_SEED=1735179794 ACP_MODEL_PATH=4546:0:0:0:3:0:0:2:13:21:20:20:26:27:27:27
    name: "a taken message yields to a promoted opener and steers it before the next Send now's mode change",
    ops: [
      SLOW_OPEN,
      USER,
      USER,
      { kind: "mode", mode: "default" },
      { kind: "send_now", pick: 0 },
      USER,
      { kind: "send_now", pick: 0 },
    ],
    flags: { model: NEON, effort: "low" },
    promoted: "user-2",
  },
];

export { CHANGE_REGRESSIONS };
