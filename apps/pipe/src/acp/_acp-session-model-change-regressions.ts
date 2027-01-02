import { DEFAULT_FLAGS } from "./_acp-model-config.ts";
import { DELIVER, END_TURN, type ModelOp, SLOW_OPEN, TO_UNOFFERED, USER } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which a message the person sent after a change of model or effort reached `agy` before the change did,
 * so it ran with what the person had changed away from: the change waited behind the one before it, and the message
 * behind it was let go. Each holds every invariant, run on every check as `REGRESSIONS` are.
 */

const TO_ARGON: ModelOp = { kind: "set_model", isOffered: true, pick: 1 };

// Seed -1752928226. The first change is queued behind the second message
// during startup. The next change arrives once the first message is running.
const OPENING_CHANGES: readonly ModelOp[] = [
  SLOW_OPEN,
  { kind: "user", priority: "later" },
  { kind: "user", priority: "later" },
  { kind: "effort", level: "high", ultracode: undefined },
  DELIVER,
  { kind: "effort", level: "max", ultracode: undefined },
];
const CANCEL_LATER: ModelOp = { kind: "cancel_message", pick: 536_140_401 };

const CHANGE_REGRESSIONS: readonly Regression[] = [
  {
    name: "effort changes during a slow open keep their order when the earlier message is cancelled",
    ops: [...OPENING_CHANGES, CANCEL_LATER],
    flags: DEFAULT_FLAGS,
  },
  {
    name: "a second copy of the later effort cannot pass the earlier queued change",
    ops: [...OPENING_CHANGES, { kind: "control_again", pick: 1 }, CANCEL_LATER],
    flags: DEFAULT_FLAGS,
  },
  {
    name: "a settings read after both effort changes agrees with the running agent",
    ops: [...OPENING_CHANGES, { kind: "get_settings" }, CANCEL_LATER],
    flags: DEFAULT_FLAGS,
  },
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
  },
  {
    name: "a read of the settings after an effort change sent while agy opens names the effort once agy answered it",
    ops: [SLOW_OPEN, USER, { kind: "effort", level: "high" }, { kind: "get_settings" }],
    flags: { ...DEFAULT_FLAGS, effort: "medium" },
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "a turn's result waits for a message steered in as the change before it reached agy",
    ops: [USER, SLOW_OPEN, { kind: "effort", level: "low" }, USER, { kind: "effort", level: "low" }, USER],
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
    promoted: "user-2",
  },
];

export { CHANGE_REGRESSIONS };
