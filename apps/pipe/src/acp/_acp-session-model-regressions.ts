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

/** `agy` holds its opens and changes of settings until delivered (`OPENS`), and the person presses Stop. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const STOP: ModelOp = { kind: "interrupt" };
const OPENS: ModelOp = { kind: "deliver" };

const REGRESSIONS: readonly Regression[] = [
  {
    name: "#119: a message sent while agy opens and stopped before it opened is answered as stopped, never run",
    ops: [SLOW_OPEN, { kind: "initialize" }, { kind: "user" }, STOP, OPENS],
  },
  {
    name: "#119: a message that started the open of agy itself, stopped before agy opened",
    ops: [SLOW_OPEN, { kind: "user" }, STOP, OPENS],
  },
  {
    name: "#119: two messages behind the open, both stopped, each answered once",
    ops: [SLOW_OPEN, { kind: "initialize" }, { kind: "user" }, { kind: "user" }, STOP, OPENS],
  },
  {
    name: "#119: a message sent after the Stop, while agy still opens, runs once agy has opened",
    ops: [SLOW_OPEN, { kind: "initialize" }, { kind: "user" }, STOP, { kind: "user" }, OPENS],
  },
  {
    name: "#119: an effort sent before the Stop, while agy opens, is still made of the agy that opens",
    ops: [SLOW_OPEN, { kind: "initialize" }, { kind: "user" }, { kind: "effort", level: "low" }, STOP, OPENS],
  },
  {
    name: "#119: a message waiting behind model changes after a turn, agy open and idle, stopped before agy had it",
    ops: [
      SLOW_OPEN,
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "user" },
      TO_XENON,
      { kind: "user" },
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "end_turn" },
      STOP,
    ],
    flags: { model: UNOFFERED_MODEL, effort: "low" },
  },
  {
    name: "#119: a Stop after agy exited under an MCP server change ahead of the message, its next open held",
    ops: [
      { kind: "initialize" },
      SLOW_OPEN,
      { kind: "control", subtype: "mcp_set_servers" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      STOP,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "#119: a message agy refused, requeued after its steer and stopped while agy was idle, answered as stopped",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "user" },
      TO_XENON,
      { kind: "finish", end: "end_turn" },
      { kind: "finish", end: "failed" },
      STOP,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a Stop while agy, lost holding the turn's prompt, is reopened to be given it again ends the turn as stopped",
    ops: [{ kind: "user" }, SLOW_OPEN, { kind: "exit" }, STOP, OPENS],
  },
  {
    name: "a Stop while agy is reopened to be given again a prompt sent to it after it exited behind an MCP reconnect",
    ops: [
      { kind: "initialize" },
      SLOW_OPEN,
      { kind: "control", subtype: "mcp_reconnect" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      STOP,
      OPENS,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a steer agy refused after the person stopped the turn it was steered into is answered as stopped, never run",
    ops: [{ kind: "user" }, { kind: "user" }, STOP, { kind: "finish", end: "failed" }],
  },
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
  {
    name: "a model change sent while agy opened, queued behind the turn that then ran, holds no message out of that turn",
    ops: [
      SLOW_OPEN,
      { kind: "initialize" },
      TO_XENON,
      { kind: "user" },
      { kind: "get_settings" },
      // The model change again, under its own id (the second request Desktop sent).
      { kind: "control_again", pick: 1 },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a mode change Desktop sent again under its id during a turn holds no message past its first answer",
    ops: [
      { kind: "initialize" },
      SLOW_OPEN,
      { kind: "user" },
      { kind: "mode", mode: "default" },
      // The mode change again, under its own id (the second request Desktop sent).
      { kind: "control_again", pick: 1 },
      { kind: "deliver" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "an effort change Desktop sent again under its id while agy opened holds no message past its first answer",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "effort", level: "high" },
      { kind: "initialize" },
      // The effort change again, under its own id (the first request Desktop sent), behind `initialize`.
      { kind: "control_again", pick: 0 },
      { kind: "slow_open", isSlow: false },
      { kind: "deliver" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

/**
 * Sequences with a Send now that showed a defect, run on every check. The message Send now moves goes ahead of the
 * messages waiting before it, which an exception excuses; nothing else may break an invariant. The first one: Send now
 * moved a message past a mode change sent after it, and the message whose turn was opening `agy` then yielded to it,
 * past that change and behind a message sent after it. The third: a steer `agy` refused after a Stop waited for its
 * stopped answer behind a message sent now after the Stop, and held a later message out of that message's turn. The
 * last: the stop Send now owed, kept while the message waited for a mode change, fell on the turn of the message sent
 * before that change, which `agy` then lost and the session told Desktop was stopped instead of giving it again.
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
    flags: { model: NEON_NAME, effort: undefined },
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
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: undefined },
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
    flags: { model: NEON_NAME, effort: "low" },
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
      { kind: "exit", isPromptFirst: false },
      { kind: "exit", isPromptFirst: false },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
];

export { REGRESSIONS, SEND_NOW_REGRESSIONS };
