import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { readStopResult } from "./verb-results-lifecycle.ts";
import type { KillResult } from "./verb-results-seat-input.ts";
import type { VerbShape as KillEpisodeShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly killEpisode: KillEpisodeShape<KillEpisodeArguments, KillResult>;
  }
}

const CAPABILITY_PLACE = 45;
const EPISODE_ID = /^seat_[1-9]\d*$/u;
export interface KillEpisodeArguments {
  readonly episodeId: string;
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
export const KILL_EPISODE_VERB: VerbSpec<KillEpisodeArguments, KillResult> = {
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
  readResult: readStopResult,
};
