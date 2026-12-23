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
    name: "a steer agy refused once the turn's earlier prompt was answered, given again with the next message, opens the next turn: the ended turn's result never comes while agy holds them",
    ops: [
      { kind: "user" },
      { kind: "exit", isPromptFirst: false },
      { kind: "mode", mode: "default" },
      SLOW_OPEN,
      { kind: "user" },
      { kind: "control_again", pick: 0 },
      { kind: "user" },
      { kind: "finish", end: "failed" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "a steer agy refused in a stopped turn, withdrawn after the turn failed, is answered once as stopped",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "get_settings" },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      STOP,
      { kind: "effort", level: "low" },
      { kind: "effort", level: "low" },
      { kind: "finish", end: "failed" },
      { kind: "cancel_message", pick: 1 },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "#86: the launcher's drain, held by a turn agy began itself, is answered when Desktop's input closes",
    ops: [
      { kind: "initialize" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
    ],
  },
  {
    name: "#86: the launcher's drain, held by a turn agy began itself, is answered when agy exits",
    ops: [
      { kind: "initialize" },
      { kind: "update", update: "agent_message_chunk" },
      { kind: "drain", canInterrupt: false },
      { kind: "exit" },
    ],
  },
  {
    name:
      "a message refused at agy's door before any read was seen, given again once reads were seen, is not told " +
      "stopped when agy exits holding it under a Stop (seed 1 at 20000 orderings, shrunk)",
    ops: [
      { kind: "user" },
      { kind: "ask", method: "session/request_permission", isIdReused: false, isUnread: true },
      { kind: "user" },
      { kind: "user" },
      { kind: "read", isCut: false },
      { kind: "finish", end: "end_turn" },
      { kind: "interrupt" },
      { kind: "exit", isPromptFirst: false },
    ],
  },
  {
    name: "a message given back at a Stop, lost with an agy that cannot be reopened, leaves the session idle",
    ops: [
      { kind: "user" },
      { kind: "start", canStart: false },
      { kind: "read", isCut: false },
      { kind: "user" },
      { kind: "finish", end: "cancelled" },
      { kind: "exit", isPromptFirst: false },
    ],
  },
];

export type { Regression };
export { REGRESSIONS };
