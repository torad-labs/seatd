import type { Regression } from "./_acp-session-model-regressions.ts";

const QUEUE_REGRESSIONS: readonly Regression[] = [
  {
    name: "seed -1989903522: repeating an effort change while the runner opens agy adds no Send now barrier",
    ops: [
      { kind: "slow_open", isSlow: true },
      { kind: "user", priority: "later" },
      { kind: "effort", level: "low" },
      { kind: "deliver" },
      { kind: "user" },
      { kind: "user" },
      { kind: "control_again", pick: 0 },
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "send_now", pick: 0 },
    ],
    flags: {
      model: "claude-antigravity--gem-4-xenon",
      effort: "low",
    },
  },
  {
    name: "#479: a repeated control during a slow model change still lets a steer join",
    ops: [
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "slow_open", isSlow: true },
      { kind: "user" },
      { kind: "initialize" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "control_again", pick: 1_221_568_055 },
      { kind: "deliver" },
      { kind: "user" },
    ],
    flags: {
      model: "claude-antigravity--gem-4-xenon",
      effort: undefined,
    },
  },
  {
    name: "#480: Send now while a refused model pick reopens with its id reused",
    ops: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "finish", end: "cancelled" },
      { kind: "exit" },
      { kind: "control_again", pick: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
    ],
    flags: {
      model: "claude-antigravity--gem-4-neon",
      effort: undefined,
    },
  },
  {
    name: "#464: inherited low refused at open is not the reason for an unsent high",
    ops: [
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "slow_open", isSlow: true },
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "exit" },
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "effort", level: "high" },
      { kind: "close_input" },
      { kind: "advance", milliseconds: 1000 },
    ],
    flags: {
      model: "claude-antigravity--gem-4-argon",
      effort: "low",
    },
  },
  {
    name: "#463: the Stop after a change and exit settles a refused steer",
    ops: [
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "initialize" },
      { kind: "interrupt" },
      { kind: "user" },
      { kind: "control", subtype: "set_permission_mode" },
      { kind: "exit" },
      { kind: "finish", end: "failed" },
      { kind: "interrupt" },
    ],
    flags: {
      model: "claude-antigravity--gem-4-neon",
      effort: "low",
    },
  },
  {
    name: "seed 538290480: a message withdrawn after agy let go of it unread is not owed an echo by a later turn agy finishes",
    ops: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "interrupt" },
      { kind: "exit" },
      { kind: "cancel_message", pick: 2 },
    ],
  },
];

export { QUEUE_REGRESSIONS };
