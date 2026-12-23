import { ROSTER_SESSION_ID } from "./_acp-fake-connection.ts";
import { BUSY_REFUSAL } from "./_acp-model-answers.ts";
import type { Held, Launch, LaunchWorld } from "./_acp-model-launch.types.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { AgentAnswer, AgyRoster, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What the session model's `agy` offers, and how it takes a model or an effort. Its roster offers two models, each with
 * the efforts it has. It opens on the model and effort asked for: a model it does not offer fails the open, and an effort
 * the model does not have leaves it at the usual one, in `agy`'s words (1.6.2). A change made while it runs holds from
 * its next message on, and is refused only while work runs in the background. It is not checked then: an effort the new
 * model does not have is said when the next turn begins, as an open says it. Each launch that is asked for neither runs
 * the roster's first model at its usual effort.
 */

const PREFIX = "claude-antigravity--";

interface OfferedModel {
  readonly upstream: string;
  readonly desktop: string;
  readonly label: string;
  readonly efforts: readonly string[];
}

const NEON: OfferedModel = {
  upstream: "gemini-4-neon",
  desktop: `${PREFIX}gem-4-neon`,
  label: "Gemini 4 Neon",
  efforts: ["medium", "high", "max"],
};
const ARGON: OfferedModel = {
  upstream: "gemini-4-argon",
  desktop: `${PREFIX}gem-4-argon`,
  label: "Gemini 4 Argon",
  efforts: ["low", "medium"],
};
const OFFERED_MODELS: readonly [OfferedModel, OfferedModel] = [NEON, ARGON];
/** A model Desktop can name that the roster does not offer, as one withdrawn since Desktop listed it. */
const UNOFFERED_MODEL = `${PREFIX}gem-4-xenon`;
/** Every level a Desktop picker can send; each model offers only some. */
const LEVELS = ["low", "medium", "high", "max"] as const;
type Level = (typeof LEVELS)[number];
const USUAL_EFFORT = "medium";
/**
 * How long the model's translator waits when it waits on time, and the two spans a time operation advances: a tick
 * too short for any wait to be due, and a model wait enough for the model's own waits. Longer waits, such as the
 * translator's own card and forwarded MCP call timeouts (`OWN_CARD_WAIT_MS`), are not reached by `advance`.
 */
const MODEL_WAIT_MS = 1000;
const MODEL_TICK_MS = 1;
/** The manual clock starts past the thinking heartbeat, as wall-clock time does, so a thought beats when it arrives. */
const MODEL_START_MS = 1000;

const MODEL_ROSTER: AgyRoster = {
  contextWindow: 1_048_576,
  models: OFFERED_MODELS.map(({ upstream, label, efforts }) => ({
    id: upstream,
    label,
    efforts,
    defaultEffort: USUAL_EFFORT,
  })),
};

/** What Desktop launched the session with: `--model`, and `--effort` when it gave one. */
interface LaunchFlags {
  readonly model: string;
  readonly effort: Level | undefined;
}

const DEFAULT_FLAGS: LaunchFlags = { model: NEON.desktop, effort: undefined };

function argvOf(flags: LaunchFlags): string[] {
  if (flags.effort === undefined) {
    return [`--model=${flags.model}`];
  }
  return [`--model=${flags.model}`, `--effort=${flags.effort}`];
}

function startingHeld(): Held {
  return { model: NEON.upstream, effort: USUAL_EFFORT };
}

/** The Desktop name of an upstream model: the roster's, or the prefix before an id the roster does not offer. */
function desktopOf(upstream: string): string {
  return OFFERED_MODELS.find((model) => model.upstream === upstream)?.desktop ?? `${PREFIX}${upstream}`;
}

function isOfferedDesktopModel(model: string | undefined): boolean {
  return OFFERED_MODELS.some((offered) => offered.desktop === model);
}

/** The efforts the model has. */
function effortsOf(upstream: string): readonly string[] {
  return OFFERED_MODELS.find((offered) => offered.upstream === upstream)?.efforts ?? [];
}

/** Whether `agy` offers the effort for the model it holds, and in which words it says not. */
function effortRefusalOf(held: Held, effort: string): string | undefined {
  const efforts = effortsOf(held.model);
  if (efforts.includes(effort)) {
    return undefined;
  }
  return `${held.model} has no "${effort}" effort (available: ${efforts.join(", ")})`;
}

/** `agy` starts at its usual effort where the model does not have the one it holds, and says so. */
function dropUnofferedEffort(trace: TraceEvent[], launch: Pick<Launch, "index" | "held" | "agent">): void {
  const { index, held, agent } = launch;
  const { effort } = held;
  const refusal = effortRefusalOf(held, effort);
  if (refusal !== undefined) {
    trace.push({ kind: "config", launch: index, option: "effort", value: effort, refusal });
    held.effort = USUAL_EFFORT;
    agent.emit({ kind: "effort_refused", effort, message: refusal });
  }
}

/** `agy`'s answer to an open, which asks for a model and an effort or for neither. */
function answerOpen(trace: TraceEvent[], launch: Launch, params: JsonRecord): AgentAnswer {
  const { index, held } = launch;
  const model = stringField(params, "model");
  const effort = stringField(params, "effort");
  trace.push({ kind: "opened", launch: index });
  if (model !== undefined) {
    let refusal: string | undefined;
    if (!OFFERED_MODELS.some((offered) => offered.upstream === model)) {
      refusal = `invalid model selection: ${model}`;
    }
    trace.push({ kind: "config", launch: index, option: "model", value: model, refusal });
    if (refusal !== undefined) {
      return { kind: "refused", message: refusal };
    }
    held.model = model;
  }
  if (effort !== undefined) {
    held.effort = effort;
    if (effortRefusalOf(held, effort) === undefined) {
      trace.push({ kind: "config", launch: index, option: "effort", value: effort, refusal: undefined });
    }
  }
  dropUnofferedEffort(trace, launch);
  return { kind: "result", result: { sessionId: ROSTER_SESSION_ID, model: held.model } };
}

/** `agy`'s answer to a change of model or effort while it runs. */
function answerChange(
  world: Pick<LaunchWorld, "trace" | "isBusy">,
  launch: Pick<Launch, "index" | "held">,
  params: JsonRecord,
): AgentAnswer {
  let refusal: string | undefined;
  if (world.isBusy) {
    refusal = BUSY_REFUSAL;
  }
  for (const option of ["model", "effort"] as const) {
    const value = stringField(params, option);
    if (value !== undefined) {
      world.trace.push({ kind: "config", launch: launch.index, option, value, refusal });
      if (refusal === undefined) {
        launch.held[option] = value;
      }
    }
  }
  if (refusal !== undefined) {
    return { kind: "refused", message: refusal };
  }
  return { kind: "result", result: {} };
}

export type { LaunchFlags, Level };
export {
  answerChange,
  answerOpen,
  argvOf,
  DEFAULT_FLAGS,
  desktopOf,
  dropUnofferedEffort,
  effortsOf,
  isOfferedDesktopModel,
  LEVELS,
  MODEL_ROSTER,
  MODEL_START_MS,
  MODEL_TICK_MS,
  MODEL_WAIT_MS,
  OFFERED_MODELS,
  startingHeld,
  UNOFFERED_MODEL,
};
