import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/* Sequences with a Send now that showed a defect, kept after the fix and run on every check, as `REGRESSIONS` are. */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
/** `agy` holds its opens and changes of settings until delivered, and the person presses Stop. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const STOP: ModelOp = { kind: "interrupt" };
const DELIVER: ModelOp = { kind: "deliver" };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };

/**
 * Sequences with a Send now that showed a defect, run on every check. The message Send now moves goes ahead of the
 * messages waiting before it, which an exception excuses; nothing else may break an invariant. The first one: Send now
 * moved a message past a mode change sent after it, and the message whose turn was opening `agy` then yielded to it,
 * past that change and behind a message sent after it. The third: a steer `agy` refused after a Stop waited for its
 * stopped answer behind a message sent now after the Stop, and held a later message out of that message's turn. The
 * last: the stop Send now owed, kept while the message waited for a mode change, fell on the turn of the message sent
 * before that change, which `agy` then lost and the session told Desktop was stopped instead of giving it again. The
 * sixth: Send now moved a message past one sent before a mode change it waited for. The seventh: Send now read no turn
 * in progress while `agy` was opened again to be given a lost turn's prompt, which a Stop counts, and answered
 * `applied` while stopping nothing.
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
  {
    name: "Send now on a message held only by a mode change agy has not answered stops the turn it was pressed in",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      { kind: "finish", end: "end_turn" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now on a message behind a mode change and a message sent before it is too late, and moves nothing",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "mode", mode: "plan" },
      { kind: "user" },
      { kind: "send_now", pick: 0 },
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now while agy is opened again to be given a lost turn's prompt stops that turn",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "user" },
      { kind: "exit", isPromptFirst: true },
      { kind: "send_now", pick: 0 },
      DELIVER,
      DELIVER,
      END_TURN,
      END_TURN,
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

export { SEND_NOW_REGRESSIONS };
