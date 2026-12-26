import { argumentsOf, isJsonObjectValue, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type PipeModelSwitch, readModelSwitches } from "./verb-pipe-seat-results.ts";
import type { VerbSpec } from "./verb-spec.ts";

interface PipeModelSwitchArguments {
  readonly provider: string;
}

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly pipeModelSwitches: VerbShape<PipeModelSwitchArguments, readonly PipeModelSwitch[]>;
  }
}

const PIPE_MODEL_SWITCHES_CAPABILITY = "pipe-model-switches";
const CAPABILITY_PLACE = 60;

/** An empty plan is authoritative. A malformed reply must not look like a route removal. */
function readPipeModelSwitches(result: JsonValue): ParseResult<readonly PipeModelSwitch[]> {
  if (!(isJsonObjectValue(result) && Array.isArray(result.modelSwitches))) {
    return malformed("missing model switches");
  }
  const switches = readModelSwitches(result.modelSwitches) ?? [];
  if (switches.length !== result.modelSwitches.length) {
    return malformed("invalid model switch");
  }
  return ok(switches);
}

/** The routing part of pipeSpawn alone: no seat allocation, adoption or launch side effects. */
const PIPE_MODEL_SWITCHES_VERB: VerbSpec<PipeModelSwitchArguments, readonly PipeModelSwitch[]> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "observe",
    targetRelations: ["granted", "host"],
  },
  waits: false,
  targetArgument: undefined,
  capability: PIPE_MODEL_SWITCHES_CAPABILITY,
  addedCapabilities: [
    { capability: PIPE_MODEL_SWITCHES_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
  ],
  parseArguments(args: JsonObject | undefined): ParseResult<PipeModelSwitchArguments> {
    const provider = requireStringField(argumentsOf(args), "provider");
    if (!(provider.ok && provider.value.startsWith("/"))) {
      return malformed("pipeModelSwitches provider must be an absolute path");
    }
    return ok({ provider: provider.value });
  },
  readResult: readPipeModelSwitches,
};

export type { PipeModelSwitchArguments };
export { PIPE_MODEL_SWITCHES_CAPABILITY, PIPE_MODEL_SWITCHES_VERB, readPipeModelSwitches };
