import { ROSTER_SESSION_ID } from "./_acp-fake.ts";
import type { TraceEvent } from "./_acp-model-trace.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What the session model's `agy` offers, and how it answers a change of model or thinking level. Its roster offers two
 * models, each with the thinking levels it has: a level is offered per model, as agy's `availableModels` lists it
 * (`<model>-<level>`). `session/set_config_option` for `model` takes a model of the roster and refuses any other; for
 * `thought_level` it takes a level the model it holds offers and refuses any other, in agy's words
 * (`Thinking level "max" is not offered for model "Gemini 4 Argon"`, measured December 2026). The words of a refused
 * model were not measured; the checks never depend on them, only on their reaching Desktop. A change of model leaves
 * the level `agy` holds as it was: what agy does to its level then was not measured either, and the checks compare
 * what Desktop is told with what this `agy` holds, whatever that is. Each launch starts at the roster's current model
 * and level, and the session asks it for its own at every open.
 */

const PREFIX = "claude-antigravity--";
const INVALID_PARAMS = -32_602;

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
const OFFERED_MODELS: readonly OfferedModel[] = [NEON, ARGON];
/** A model Desktop can name that the roster does not offer, as one withdrawn since Desktop listed it. */
const UNOFFERED_MODEL = `${PREFIX}gem-4-xenon`;
/** Every level a Desktop picker can send; each model offers only some. */
const LEVELS = ["low", "medium", "high", "max"] as const;
type Level = (typeof LEVELS)[number];
const STARTING_EFFORT = "medium";
/**
 * How long the model's translator waits when it waits on time, and the two spans a time operation advances: a tick
 * too short for any wait to be due, and a model wait enough for the model's own waits. Longer waits, such as the
 * translator's own card and forwarded MCP call timeouts (`OWN_CARD_WAIT_MS`), are not reached by `advance`.
 */
const MODEL_WAIT_MS = 1000;
const MODEL_TICK_MS = 1;
/** The manual clock starts past the thinking heartbeat, as wall-clock time does, so a thought beats when it arrives. */
const MODEL_START_MS = 1000;

/**
 * How the run's `agy` handles a prompt steered into one it is already running:
 * - `steer_done`: answers the earlier prompt `end_turn` at once, as agy 1.5.17 was measured to;
 * - `queue`: leaves the earlier prompt open to be answered by a later `finish` (FIFO), which also lets an opening
 *   prompt be refused after a steer was taken;
 * - `steer_cancelled`: answers the earlier prompt `cancelled` when a steer is taken.
 */
const AGENT_VARIANTS = ["steer_done", "queue", "steer_cancelled"] as const;
type AgentVariant = (typeof AGENT_VARIANTS)[number];

const MODEL_ROSTER: JsonRecord = {
  sessionId: ROSTER_SESSION_ID,
  configOptions: [
    {
      id: "model",
      currentValue: NEON.upstream,
      options: OFFERED_MODELS.map((model) => ({ value: model.upstream, name: model.label })),
    },
    {
      id: "thought_level",
      currentValue: STARTING_EFFORT,
      options: LEVELS.map((level) => ({ value: level, name: level })),
    },
  ],
  models: {
    availableModels: OFFERED_MODELS.flatMap((model) =>
      model.efforts.map((effort) => ({ modelId: `${model.upstream}-${effort}` })),
    ),
  },
};

/** What Desktop launched the session with: `--model`, and `--effort` when it gave one. */
interface LaunchFlags {
  readonly model: string;
  readonly effort: Level | undefined;
  /**
   * Not a flag Desktop passes but how the run's `agy` behaves where a real one was not seen: whether one resuming the
   * conversation reads first what the one before it had not read when it exited or was closed (`_acp-model-reads.ts`).
   */
  readonly isLostCopyRead?: boolean;
  /**
   * Not a flag Desktop passes but how a future agent might handle steered prompts (`_acp-model-launch.ts`). Defaults
   * to `"steer_done"`, the measured agy 1.5.17 behavior.
   */
  readonly agentVariant?: AgentVariant;
}

const DEFAULT_FLAGS: LaunchFlags = { model: NEON.desktop, effort: undefined };

function argvOf(flags: LaunchFlags): string[] {
  if (flags.effort === undefined) {
    return [`--model=${flags.model}`];
  }
  return [`--model=${flags.model}`, `--effort=${flags.effort}`];
}

/** The model and level one launch of `agy` holds. */
interface Held {
  model: string;
  effort: string;
}

function startingHeld(): Held {
  return { model: NEON.upstream, effort: STARTING_EFFORT };
}

/** The Desktop name of an upstream model: the roster's, or the prefix before an id the roster does not offer. */
function desktopOf(upstream: string): string {
  return OFFERED_MODELS.find((model) => model.upstream === upstream)?.desktop ?? `${PREFIX}${upstream}`;
}

function isOfferedDesktopModel(model: string | undefined): boolean {
  return OFFERED_MODELS.some((offered) => offered.desktop === model);
}

function refusalOf(held: Held, option: string, value: string): string | undefined {
  if (option === "model") {
    if (OFFERED_MODELS.some((offered) => offered.upstream === value)) {
      return undefined;
    }
    return `Model "${value}" is not offered`;
  }
  const model = OFFERED_MODELS.find((offered) => offered.upstream === held.model);
  if (model?.efforts.includes(value) === true) {
    return undefined;
  }
  return `Thinking level "${value}" is not offered for model "${model?.label ?? held.model}"`;
}

/** `agy`'s answer to `session/set_config_option`; a model or level it takes is the one it holds from then on. */
function answerConfig(
  trace: TraceEvent[],
  launch: { readonly index: number; readonly held: Held },
  params: JsonRecord,
): AcpAnswer {
  const option = stringField(params, "configId") ?? "";
  const value = stringField(params, "value") ?? "";
  if (option !== "model" && option !== "thought_level") {
    return { kind: "result", result: {} };
  }
  const refusal = refusalOf(launch.held, option, value);
  trace.push({ kind: "config", launch: launch.index, option, value, refusal });
  if (refusal !== undefined) {
    return { kind: "refused", code: INVALID_PARAMS, message: refusal };
  }
  if (option === "model") {
    launch.held.model = value;
  } else {
    launch.held.effort = value;
  }
  return { kind: "result", result: {} };
}

export type { AgentVariant, Held, LaunchFlags, Level };
export {
  AGENT_VARIANTS,
  answerConfig,
  argvOf,
  DEFAULT_FLAGS,
  desktopOf,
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
