import { VERB_TABLE } from "./verbs.ts";
import type { SpawnArguments } from "./verbs-spawn-labels.ts";

/** What a verb's parser is handed: the frame's `args`, which may be absent. */
export type Args = Parameters<(typeof VERB_TABLE)["write"]["parseArguments"]>[0];

export const spawn: typeof VERB_TABLE.spawn.parseArguments = VERB_TABLE.spawn.parseArguments;

/** What a spawn that names only its seat and provider parses to. */
export const bareSpawn: SpawnArguments = {
  seat: "builder-a",
  provider: "claude",
  workDir: ".",
  episodeLabel: undefined,
  extraArgs: [],
  env: {},
  model: undefined,
  labels: {},
};
