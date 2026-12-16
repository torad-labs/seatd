import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * Sequences that showed a defect the model's exceptions once excused, kept after the fix so the model runs each of
 * them on every check (`acp-session-model.service.test.ts`), whatever the random draw reaches.
 */

interface Regression {
  /** The issue, and what a person saw. */
  readonly name: string;
  readonly ops: readonly ModelOp[];
  /** What Desktop launched the sequence with, when not the default. */
  readonly flags?: LaunchFlags;
}

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const ARGON_NAME: string = OFFERED_MODELS[1]?.desktop ?? UNOFFERED_MODEL;
const TO_XENON: ModelOp = { kind: "set_model", isOffered: false, pick: 0 };

/** `agy` ends under an MCP reconnect, which starts the next `agy`; its open is held while Desktop sends a change. */
const RECONNECT_OPENING: readonly ModelOp[] = [
  { kind: "initialize" },
  { kind: "slow_open", isSlow: true },
  { kind: "control", subtype: "mcp_reconnect" },
  { kind: "exit" },
];

/** `agy` ends under a permission-mode change while its next open would be held, and Desktop then sends a change. */
const MODE_ENDED: readonly ModelOp[] = [
  { kind: "initialize" },
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "slow_open", isSlow: true },
  { kind: "mode", mode: "plan" },
  { kind: "exit", isPromptFirst: false },
];

const REGRESSIONS: readonly Regression[] = [
  {
    name: "#104: a model sent while agy opens, which the agy that opens refuses, and the settings read after it",
    ops: [...RECONNECT_OPENING, TO_XENON, { kind: "deliver" }, { kind: "get_settings" }],
  },
  {
    name: "#104: an effort sent while agy opens, which the agy that opens refuses, and the settings read after it",
    ops: [
      ...RECONNECT_OPENING,
      { kind: "effort", level: "low" },
      { kind: "deliver" },
      { kind: "get_settings" },
    ],
  },
  {
    name: "#104: a model sent after agy ended under a mode change, and the next turn's lines",
    ops: [...MODE_ENDED, TO_XENON, { kind: "deliver" }, { kind: "get_settings" }, { kind: "user" }],
  },
  {
    name: "#104: an effort sent after agy ended under a mode change, and the settings read after it",
    ops: [...MODE_ENDED, { kind: "effort", level: "max" }, { kind: "deliver" }, { kind: "get_settings" }],
    flags: { model: ARGON_NAME, effort: undefined },
  },
  {
    name: "#106: a model refused at the open a change started",
    ops: [{ kind: "initialize" }, { kind: "effort", level: "medium" }],
    flags: { model: UNOFFERED_MODEL, effort: undefined },
  },
  {
    name: "#107: messages after a mode change in flight when agy ended, whose open failed on a staged model",
    ops: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      TO_XENON,
      { kind: "mode", mode: "default" },
      { kind: "slow_open", isSlow: false },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "user" },
    ],
  },
  {
    name: "#107: a message after a mode change in flight when agy ended, whose open agy left",
    ops: [
      { kind: "user" },
      { kind: "slow_open", isSlow: true },
      { kind: "mode", mode: "default" },
      { kind: "exit" },
      { kind: "exit" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
];

export { REGRESSIONS };
