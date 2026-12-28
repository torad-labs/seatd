import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which Desktop sent a change again under an id it already used, which showed a message held behind the
 * change's second copy. Each is run on every check and holds every invariant, as `REGRESSIONS` do.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
/** `agy` holds its opens and changes of settings until delivered. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const TO_XENON: ModelOp = { kind: "set_model", isOffered: false, pick: 0 };

const RESENT_REGRESSIONS: readonly Regression[] = [
  {
    name: "every copy of a model change queued during startup releases steering after its answer",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "initialize" },
      TO_XENON,
      { kind: "initialize" },
      { kind: "control_again", pick: 1 },
      { kind: "finish", end: "end_turn" },
      { kind: "control_again", pick: 1 },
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
  {
    name: "an effort change sent again after agy exited with a permission card open holds no message out of the next turn",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "effort", level: "low" },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
      { kind: "ask", ask: "leave" },
      { kind: "exit" },
      // The effort change again, under its own id (the first request Desktop sent).
      { kind: "control_again", pick: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a model change sent again after agy exited while opening holds no message out of the next turn",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "set_model", isOffered: false, pick: 0 },
      { kind: "exit" },
      { kind: "user" },
      { kind: "control_again", pick: 0 },
      { kind: "deliver" },
      { kind: "deliver" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "a mode change sent again while agy opened holds no message out of the turn",
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "mode", mode: "default" },
      { kind: "control_again", pick: 0 },
      { kind: "deliver" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "an effort change sent again while agy is opened again holds no message out of the turn given again there",
    // Seed 315235819: the first was answered as the next agy opened, and the second held a message past that answer.
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "effort", level: "low" },
      { kind: "finish", end: "end_turn" },
      { kind: "initialize" },
      { kind: "exit" },
      // The effort change again, under its own id (the first request Desktop sent).
      { kind: "control_again", pick: 1_104_237_628 },
      { kind: "deliver" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
  {
    name: "an effort change sent again after agy exited during a turn holds no message out of the turn given again",
    // Seed 1129349804, from main's sweep: the second copy held the message until the first message's turn ended.
    ops: [
      { kind: "user" },
      SLOW_OPEN,
      { kind: "effort", level: "low" },
      { kind: "exit" },
      // The effort change again, under its own id (the first request Desktop sent).
      { kind: "control_again", pick: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "a model change sent again while an earlier copy of it is unanswered holds no message agy was given it before",
    // Seed -2004700010, from CI: the checker took the first copy's answer for the answer to every copy, so it called
    // the last one a new change, though agy had been asked for that model before the message.
    ops: [
      { kind: "set_model", isOffered: true, pick: 0 },
      SLOW_OPEN,
      { kind: "user" },
      // The model change again, under its own id (the first request Desktop sent), here and twice below.
      { kind: "control_again", pick: 0 },
      { kind: "exit" },
      { kind: "user" },
      { kind: "control_again", pick: 0 },
      { kind: "finish", end: "end_turn" },
      { kind: "control_again", pick: 0 },
      { kind: "user" },
    ],
    flags: { model: UNOFFERED_MODEL, effort: "low" },
  },
];

/** Those whose sequence also shows a violation a named exception excuses, which every other invariant holds past. */
const EXCUSED_RESENT_REGRESSIONS: readonly Regression[] = [
  {
    name: "an effort change sent again behind a drain while agy opened holds no message out of the turn that then ran",
    // Seed -1297376338, from main's sweep: the second message waited for the first turn's result. The effort sent
    // before `initialize` is answered at once, as the exception for a change answered before initialize says.
    ops: [
      { kind: "effort", level: "low" },
      SLOW_OPEN,
      { kind: "initialize" },
      { kind: "effort", level: "low" },
      { kind: "drain", canInterrupt: false },
      { kind: "user" },
      // The second effort change again, under its own id (the third request Desktop sent).
      { kind: "control_again", pick: 30 },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
    ],
    flags: { model: NEON_NAME, effort: "low" },
  },
];

export { EXCUSED_RESENT_REGRESSIONS, RESENT_REGRESSIONS };
