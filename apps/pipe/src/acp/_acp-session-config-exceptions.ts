import { type LaunchFlags, OFFERED_MODELS, UNOFFERED_MODEL } from "./_acp-model-config.ts";
import type { Trace } from "./_acp-model-trace.ts";
import {
  isJoinedOpenClaim,
  isLaunchFlagAnswer,
  isRefusedAtOpenFor,
} from "./_acp-session-config-conditions.ts";
import type { Invariant } from "./_acp-session-invariants.ts";
import type { ModelOp } from "./_acp-session-model-ops.ts";

/*
 * The model picker's known violations, judged (`_acp-session-model-exceptions.ts` says how an exception is read).
 */

interface Exception {
  readonly invariant: Invariant;
  readonly subject: string;
  readonly verdict: "intended" | "defect";
  readonly why: string;
  /** The translator's functions that decide it. */
  readonly cite: string;
  /** Whether, in this run, the violation about this request or message is the known one. */
  holdsFor(trace: Trace, about: string | undefined): boolean;
  /** The shortest sequence that shows it; a test checks it still does. */
  readonly minimal: readonly ModelOp[];
  /** What Desktop launched that sequence with, when not the default. */
  readonly flags?: LaunchFlags;
}

const ARGON_NAME: string = OFFERED_MODELS[1]?.desktop ?? UNOFFERED_MODEL;

const JOINED_WHY =
  "A model or effort change sent while an open is in flight (here one a permission-mode change started when agy " +
  "ended under it, reviveAfterEndedMode) joins that open (ensureLiveSession is single-flight). The open was " +
  "snapshotted with the session's earlier value, so the change is asked for afterwards by the resync " +
  "(resyncModeAndModel, resyncEffortAndMcp), which ignores agy's refusal; answerByOpening then answers success, " +
  "and the session holds and reports the value agy refused. Review item M1, unfixed.";
const JOINED_CITE = "answerByOpening, ensureLiveSession, resyncModeAndModel, resyncEffortAndMcp";
const JOINED_MODEL: readonly ModelOp[] = [
  { kind: "initialize" },
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "slow_open", isSlow: true },
  { kind: "mode", mode: "plan" },
  { kind: "exit", isPromptFirst: false },
  { kind: "set_model", isOffered: false, pick: 0 },
  { kind: "deliver" },
];
const JOINED_EFFORT: readonly ModelOp[] = [
  { kind: "initialize" },
  { kind: "user" },
  { kind: "finish", end: "end_turn" },
  { kind: "slow_open", isSlow: true },
  { kind: "mode", mode: "plan" },
  { kind: "exit", isPromptFirst: false },
  { kind: "effort", level: "max" },
  { kind: "deliver" },
];
const ARGON_FLAGS: LaunchFlags = { model: ARGON_NAME, effort: undefined };

interface Shown {
  readonly subject: string;
  readonly minimal: readonly ModelOp[];
  readonly flags?: LaunchFlags;
}

/** M1, one entry for each way it shows: the change's own answer, and a settings read after it. */
const JOINED_SHOWN: readonly Shown[] = [
  { subject: "a model answered as taken that agy does not hold", minimal: JOINED_MODEL },
  {
    subject: "settings naming a model agy does not hold",
    minimal: [...JOINED_MODEL, { kind: "get_settings" }],
  },
  {
    subject: "an effort answered as taken that agy does not hold",
    minimal: JOINED_EFFORT,
    flags: ARGON_FLAGS,
  },
  {
    subject: "settings naming an effort agy does not hold",
    minimal: [...JOINED_EFFORT, { kind: "get_settings" }],
    flags: ARGON_FLAGS,
  },
];

const JOINED_OPEN: readonly Exception[] = JOINED_SHOWN.map(
  (shown): Exception => ({
    invariant: "no answer claims a model or an effort agy refused or does not hold",
    verdict: "defect",
    why: JOINED_WHY,
    cite: JOINED_CITE,
    holdsFor: isJoinedOpenClaim,
    ...shown,
  }),
);

const CONFIG_EXCEPTIONS: readonly Exception[] = [
  {
    invariant: "no answer claims a model or an effort agy refused or does not hold",
    subject: "a change answered before initialize, which agy then refused",
    verdict: "intended",
    why:
      "Before initialize no agy runs and none is started. A model or effort Desktop sends then is kept for the " +
      "open to come and answered success at once, as the launch's own flags are (applyWithoutAgent). When agy " +
      "then refuses the model, the open fails, and each message and settings read says so. When it refuses the " +
      "effort, the session stops holding and reporting it. Answering only once agy took it is the owner's call.",
    cite: "applyWithoutAgent, applyInitialConfig, openAndAdoptLiveSession",
    holdsFor: isLaunchFlagAnswer,
    minimal: [{ kind: "set_model", isOffered: false, pick: 0 }, { kind: "initialize" }],
  },
  {
    invariant: "a refused change's error carries agy's own reason",
    subject: "an error leaving out agy's refusal of model at open",
    verdict: "defect",
    why:
      "A change made with no agy running starts agy with what the session holds. When that open fails because agy " +
      "refuses the model, the reply is the open's reason, built from a fixed prefix (seatd-pipe: agy refused initial " +
      "model <id>) with agy's own words only in the log (sendInitialConfig). A running agy's refusal reaches Desktop " +
      "in its words (unusableReasonOf). #TBD-1.",
    cite: "sendInitialConfig, configureAndSettle, answerByOpening",
    holdsFor: isRefusedAtOpenFor("model"),
    minimal: [{ kind: "initialize" }, { kind: "effort", level: "medium" }],
    flags: { model: UNOFFERED_MODEL, effort: undefined },
  },
  {
    invariant: "a refused change's error carries agy's own reason",
    subject: "an error leaving out agy's refusal of thought_level at open",
    verdict: "defect",
    why:
      "An effort chosen with no agy running starts agy with it. When agy opens but refuses the level, the reply is a " +
      "sentence of the translator's (agy does not offer effort <level> for this model), which asserts a cause agy " +
      "never gave, whatever agy's refusal said; agy's words are only in the log (stageEffort, refusalAfterOpen). A " +
      "running agy's refusal reaches Desktop in its words. #TBD-2.",
    cite: "stageEffort, answerByOpening, applyInitialConfig",
    holdsFor: isRefusedAtOpenFor("thought_level"),
    minimal: [{ kind: "initialize" }, { kind: "exit" }, { kind: "effort", level: "low" }],
  },
  ...JOINED_OPEN,
];

export type { Exception };
export { CONFIG_EXCEPTIONS };
