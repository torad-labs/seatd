import { DEFAULT_FLAGS, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { SLOW_OPEN, TO_UNOFFERED } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Sequences in which Desktop sent a change again under an id it already used, which showed a message held behind the
 * change's second copy. Each is run on every check and holds every invariant, as `REGRESSIONS` do.
 */

const ARGON: string = OFFERED_MODELS[1].desktop;

const RESENT_REGRESSIONS: readonly Regression[] = [
  {
    name: "every copy of a model change queued during startup releases steering after its answer",
    ops: [
      SLOW_OPEN,
      { kind: "user" },
      { kind: "initialize" },
      TO_UNOFFERED,
      { kind: "initialize" },
      { kind: "control_again", pick: 1 },
      { kind: "finish", end: "end_turn" },
      { kind: "control_again", pick: 1 },
      { kind: "user" },
    ],
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
  {
    name: "a model change sent while agy opened, queued behind the turn that then ran, holds no message out of that turn",
    ops: [
      SLOW_OPEN,
      { kind: "initialize" },
      TO_UNOFFERED,
      { kind: "user" },
      { kind: "get_settings" },
      // The model change again, under its own id (the second request Desktop sent).
      { kind: "control_again", pick: 1 },
      { kind: "finish", end: "end_turn" },
      { kind: "user" },
    ],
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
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
  {
    name: "an effort sent again after a model without it was picked is refused, and its first copy still taken, as agy exits",
    // Seed 997048625, from the sweep before 0.5.1: the checker took the first copy's answer for the refused one's.
    ops: [
      { kind: "user", priority: "later" },
      { kind: "effort", level: "max" },
      { kind: "set_model", isOffered: true, pick: 1 },
      // The effort change again, under its own id (the first request Desktop sent).
      { kind: "control_again", pick: 0 },
      { kind: "exit" },
    ],
  },
  {
    name: "an effort sent again after a model without it and an effort it has were picked is refused, its first copy replaced",
    // Seed -348160576, from the same sweep.
    ops: [
      { kind: "user", priority: "later" },
      { kind: "initialize" },
      { kind: "effort", level: "max" },
      { kind: "set_model", isOffered: true, pick: 1 },
      { kind: "effort", level: "low" },
      // The first effort change again, under its own id (the second request Desktop sent).
      { kind: "control_again", pick: 1 },
    ],
  },
  {
    name: "an effort sent again while agy opens is made with its first copy, before the effort picked after that one",
    // Seed 1219493295, from CI: the checker took the second copy for a choice made after every other.
    ops: [
      { kind: "control", subtype: "add_directory" },
      SLOW_OPEN,
      { kind: "send_now", pick: 0 },
      { kind: "user" },
      { kind: "effort", level: "low" },
      { kind: "effort", level: "high" },
      { kind: "effort", level: "medium" },
      { kind: "effort", level: "low" },
      // The second effort change again, under its own id (the fourth request Desktop sent).
      { kind: "control_again", pick: 21 },
    ],
  },
  {
    name: "an effort sent again twice after a model without it was picked is refused twice, its first copy still taken",
    // Found by drawing mostly changes and repeats of them: the checker looked back past one refused copy only.
    ops: [
      { kind: "user" },
      { kind: "effort", level: "low" },
      { kind: "set_model", isOffered: true, pick: 0 },
      { kind: "effort", level: "medium" },
      // The first effort change again, under its own id (the first request Desktop sent), twice.
      { kind: "control_again", pick: 0 },
      { kind: "control_again", pick: 0 },
    ],
    flags: { ...DEFAULT_FLAGS, model: ARGON },
  },
  {
    name: "a change replaced by one sent again claims nothing, though that one's own answer is still to come",
    // Found the same way: the checker counted a later change only once it was answered.
    ops: [
      { kind: "effort", level: "medium" },
      { kind: "effort", level: "medium" },
      { kind: "user" },
      SLOW_OPEN,
      { kind: "effort", level: "max" },
      { kind: "control_again", pick: 1_280_290_915 },
      { kind: "exit" },
      { kind: "initialize" },
      // The first effort change again, under its own id (the first request Desktop sent), here and below.
      { kind: "control_again", pick: 1_001_415_400 },
      { kind: "user" },
      TO_UNOFFERED,
      { kind: "finish", end: "failed" },
      { kind: "effort", level: "high" },
      { kind: "effort", level: "max" },
      { kind: "control_again", pick: 1_239_885_590 },
    ],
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
    flags: { ...DEFAULT_FLAGS, effort: "low" },
  },
];

export { EXCUSED_RESENT_REGRESSIONS, RESENT_REGRESSIONS };
