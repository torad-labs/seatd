import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { objectOf, requireBoolean } from "./result-field-readers.ts";
import type { KillResult } from "./verb-results-seat-input.ts";
import type { VerbShape as KillEpisodeShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly killEpisode: KillEpisodeShape<KillEpisodeArguments, KillEpisodeResult>;
  }
}

const CAPABILITY_PLACE = 45;
const EPISODE_ID = /^seat_[1-9]\d*$/u;

function wholeNumber(value: JsonValue | undefined): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return undefined;
}

/** A code or signal this build can name; anything else, like a signal of 0, is no evidence, never a failure. */
function readObservedExit(value: JsonValue | undefined): ObservedExit | undefined {
  if (value === undefined || !isJsonObjectValue(value)) {
    return undefined;
  }
  const exitCode = wholeNumber(value.exitCode);
  let signal = wholeNumber(value.signal);
  if (signal === 0) {
    signal = undefined;
  }
  if (exitCode === undefined && signal === undefined) {
    return undefined;
  }
  return { exitCode, signal };
}

/**
 * `killed` is required, as a fleet verb's. The exit counts only beside a positive answer, and an exit this build
 * cannot read leaves the Stop itself readable: the exit is extra evidence, and a Stop that happened stays one.
 */
function readKillEpisodeResult(result: JsonValue): ParseResult<KillEpisodeResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const isKilled = requireBoolean(shape.value, "killed");
  if (!isKilled.ok) {
    return isKilled;
  }
  if (!isKilled.value) {
    return ok({ isKilled: false, observedExit: undefined });
  }
  return ok({ isKilled: true, observedExit: readObservedExit(shape.value.observedExit) });
}

export interface KillEpisodeArguments {
  readonly episodeId: string;
}

/**
 * How a process was seen to end, as a roster row says it: an exit code, or the number of the signal that ended it.
 * It is evidence of the end, never of its cause: another signal, or the process itself, may have ended it first.
 */
export interface ObservedExit {
  readonly exitCode: number | undefined;
  readonly signal: number | undefined;
}

/**
 * `killed` as every Stop answers, and `observedExit` when the daemon saw the episode's own process end before it
 * answered. A positive answer without one only says the Stop was delivered: it does not say the process has ended.
 * A daemon built before this field never sends it, and a peer built before it ignores it.
 */
export interface KillEpisodeResult extends KillResult {
  readonly observedExit: ObservedExit | undefined;
}

export const KILL_EPISODE_CAPABILITY = "kill-episode";

export function isSeatEpisodeId(value: unknown): value is `seat_${number}` {
  return (
    typeof value === "string" &&
    EPISODE_ID.test(value) &&
    Number.isSafeInteger(Number(value.slice("seat_".length)))
  );
}

/** No seat-name target: the dispatcher must pass the roster ID through without resolving aliases. */
export const KILL_EPISODE_VERB: VerbSpec<KillEpisodeArguments, KillEpisodeResult> = {
  verbClass: "selfOnly",
  targetArgument: undefined,
  capability: KILL_EPISODE_CAPABILITY,
  addedCapabilities: [{ capability: KILL_EPISODE_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments(args: JsonObject | undefined): ParseResult<KillEpisodeArguments> {
    const episodeId = args?.episodeId;
    if (!isSeatEpisodeId(episodeId)) {
      return malformed("killEpisode requires a canonical episodeId");
    }
    return ok({ episodeId });
  },
  readResult: readKillEpisodeResult,
};
