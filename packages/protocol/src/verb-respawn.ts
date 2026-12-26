import {
  argumentsOf,
  optionalStringField,
  requireStringField,
  strictOptionalStringArrayField,
  stringRecordField,
} from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  parseSpawnOptions,
  SPAWN_DETACHED_CAPABILITY,
  SPAWN_GRID_CAPABILITY,
  SPAWN_OPTIONS_CAPABILITY,
  type SpawnOptions,
} from "./spawn-options.ts";
import { readSpawnResult, type SpawnResult } from "./verb-results-spawn.ts";
import type { VerbShape as RespawnVerbShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly respawn: RespawnVerbShape<RespawnArguments, SpawnResult>;
  }
}

const CAPABILITY_PLACE = 24;
const GRID_CAPABILITY_PLACE = 26;
const DETACHED_CAPABILITY_PLACE = 27;

function parseArgv(args: JsonObject): ParseResult<readonly string[] | undefined> {
  const argv = strictOptionalStringArrayField(args, "argv");
  if (!argv.ok || argv.value === undefined) {
    return argv;
  }
  const [executable] = argv.value;
  if (executable === undefined || executable.length === 0) {
    return malformed("argv must contain an executable");
  }
  if (argv.value.some((argument) => argument.includes("\0"))) {
    return malformed("argv contains NUL");
  }
  return argv;
}

/**
 * `respawn`, as `tmux respawn-pane -k` restarts a pane: the seat's process, running or exited, is ended and the
 * seat is spawned again under its name with what it was last spawned with, changed only where this names. A
 * field left out keeps the last spawn's; `env`, when sent, replaces its environment whole.
 */
export interface RespawnArguments extends SpawnOptions {
  readonly seat: string;
  /** The program and its arguments, replacing the last spawn's provider and extra arguments. */
  readonly argv: readonly string[] | undefined;
  readonly workDir: string | undefined;
  readonly env: Readonly<Record<string, string>> | undefined;
}

export function parseRespawn(args: JsonObject | undefined): ParseResult<RespawnArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const argv = parseArgv(present);
  if (!argv.ok) {
    return argv;
  }
  const options = parseSpawnOptions(present);
  if (!options.ok) {
    return options;
  }
  let env: Readonly<Record<string, string>> | undefined;
  if (present.env !== undefined && present.env !== null) {
    const sent = stringRecordField(present, "env");
    if (!sent.ok) {
      return sent;
    }
    env = sent.value;
  }
  return ok({
    seat: seat.value,
    argv: argv.value,
    workDir: optionalStringField(present, "workDir"),
    env,
    ...options.value,
  });
}

/** As `spawn`: the host, a role and a seat may call it; an attach principal may not. */
export const RESPAWN_VERB: VerbSpec<RespawnArguments, SpawnResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SPAWN_OPTIONS_CAPABILITY,
  addedCapabilities: [
    { capability: SPAWN_OPTIONS_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined },
    { capability: SPAWN_GRID_CAPABILITY, place: GRID_CAPABILITY_PLACE, optIn: undefined },
    { capability: SPAWN_DETACHED_CAPABILITY, place: DETACHED_CAPABILITY_PLACE, optIn: undefined },
  ],
  parseArguments: parseRespawn,
  readResult: readSpawnResult,
};
