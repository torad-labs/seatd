import { OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";
import type { Regression } from "./_acp-session-model-regressions.ts";

/*
 * Send now pressed twice in one turn: first on a waiting message while the runner had taken another for `agy`, which
 * waited for a mode change `agy` had not answered, then on that taken message. The first moved its message ahead and
 * owed the taken message's turn a stop; the second was answered `applied` as though the taken message were still next,
 * because the message moved ahead was not admitted yet, and the taken message then yielded to it once it was. Each
 * answer must say what happened in that turn: the first is `applied` and its message goes first, the second is
 * `too_late`. The message Send now moves goes ahead of the messages waiting before it, which an exception excuses;
 * nothing else may break an invariant. Run on every check.
 */

const NEON_NAME: string = OFFERED_MODELS[0]?.desktop ?? UNOFFERED_MODEL;
const USER: ModelOp = { kind: "user" };
/** `agy` holds its opens and changes of settings until delivered. */
const SLOW_OPEN: ModelOp = { kind: "slow_open", isSlow: true };
const END_TURN: ModelOp = { kind: "finish", end: "end_turn" };
const MODE: ModelOp = { kind: "mode", mode: "default" };
/** Send now on the latest message, then on the one before it: the message the runner took for `agy`. */
const LATEST_NOW: ModelOp = { kind: "send_now", pick: 0 };

const TWICE_REGRESSIONS: readonly Regression[] = [
  {
    name: "Send now twice in one turn, the second on the message on its way to agy: the second is too late, the first goes first",
    // Seed 1643372849.
    ops: [USER, SLOW_OPEN, END_TURN, MODE, USER, USER, LATEST_NOW, { kind: "send_now", pick: 603_322_957 }],
    flags: { model: NEON_NAME, effort: undefined },
  },
  {
    name: "Send now twice in one turn after agy opened slowly: each answer says what happened in that turn",
    // Seed 1652208970: the turn before the two opened while `agy` was slow to open.
    ops: [
      SLOW_OPEN,
      USER,
      END_TURN,
      END_TURN,
      MODE,
      USER,
      USER,
      LATEST_NOW,
      { kind: "send_now", pick: 237_157_150 },
    ],
    flags: { model: NEON_NAME, effort: undefined },
  },
];

export { TWICE_REGRESSIONS };
