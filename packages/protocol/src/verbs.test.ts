import { describe } from "bun:test";
import { accepts, type Row, refusal, runRows } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

/** A value of the wrong type for a field that must hold strings. */
const A_NUMBER = 7;
const bareSpawn = {
  seat: "builder-a",
  provider: "claude",
  workDir: ".",
  episodeLabel: undefined,
  extraArgs: [],
  env: {},
  model: undefined,
  labels: {},
};

const spawnRows: readonly Row[] = [
  { name: "no args at all is a missing seat", args: undefined, expected: refusal("missing seat") },
  { name: "an absent seat", args: {}, expected: refusal("missing seat") },
  {
    name: "a seat that is not a string",
    args: { seat: 1, provider: "claude" },
    expected: refusal("missing seat"),
  },
  { name: "an absent provider", args: { seat: "builder-a" }, expected: refusal("missing provider") },
  {
    name: "a seat and a provider are all it takes, and workDir defaults to the current directory",
    args: { seat: "builder-a", provider: "claude" },
    expected: accepts(bareSpawn),
  },
  {
    name: "a workDir is taken as given",
    args: { seat: "builder-a", provider: "claude", workDir: "/srv/work" },
    expected: accepts({ ...bareSpawn, workDir: "/srv/work" }),
  },
  {
    name: "a workDir that is not a string falls back to the default",
    args: { seat: "builder-a", provider: "claude", workDir: 7 },
    expected: accepts(bareSpawn),
  },
  {
    name: "an episode label and a model are carried through",
    args: { seat: "builder-a", provider: "claude", episodeLabel: "ep-1", model: "opus" },
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      model: "opus",
      labels: { episodeLabel: "ep-1" },
    }),
  },
  {
    name: "extra arguments are carried through",
    args: { seat: "builder-a", provider: "claude", extraArgs: ["--model", "opus"] },
    expected: accepts({ ...bareSpawn, extraArgs: ["--model", "opus"] }),
  },
  {
    name: "extra arguments that are not an array read as none",
    args: { seat: "builder-a", provider: "claude", extraArgs: "--model" },
    expected: accepts(bareSpawn),
  },
  {
    name: "an extra argument that is not a string is refused",
    args: { seat: "builder-a", provider: "claude", extraArgs: ["--model", A_NUMBER] },
    expected: refusal("extraArgs must contain only strings"),
  },
  {
    name: "an environment is carried through",
    args: { seat: "builder-a", provider: "claude", env: Object.fromEntries([["TORAD_RUN", "1"]]) },
    expected: accepts({ ...bareSpawn, env: Object.fromEntries([["TORAD_RUN", "1"]]) }),
  },
  {
    name: "an environment that is not an object reads as empty",
    args: { seat: "builder-a", provider: "claude", env: 7 },
    expected: accepts(bareSpawn),
  },
  {
    name: "an environment value that is not a string is refused",
    args: { seat: "builder-a", provider: "claude", env: Object.fromEntries([["TORAD_RUN", 1]]) },
    expected: refusal("env.TORAD_RUN must be a string"),
  },
  {
    name: "a lineage without an episode label has nothing to key off",
    args: { seat: "builder-a", provider: "claude", policyLineage: { modelId: "opus" } },
    expected: refusal("policyLineage requires episodeLabel — lineage keys off the episode"),
  },
  {
    name: "a lineage that is not an object",
    args: { seat: "builder-a", provider: "claude", episodeLabel: "ep-1", policyLineage: "opus" },
    expected: refusal("policyLineage must be an object"),
  },
  {
    name: "a lineage that is an array",
    args: { seat: "builder-a", provider: "claude", episodeLabel: "ep-1", policyLineage: ["opus"] },
    expected: refusal("policyLineage must be an object"),
  },
  {
    name: "a lineage field outside the closed set",
    args: {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      policyLineage: { modelId: "opus", nope: "x" },
    },
    expected: refusal("unknown policyLineage field: nope"),
  },
  {
    name: "a blank lineage value",
    args: {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      policyLineage: { modelId: "   " },
    },
    expected: refusal("policyLineage.modelId must be a non-blank string"),
  },
  {
    name: "a lineage value that is not a string",
    args: { seat: "builder-a", provider: "claude", episodeLabel: "ep-1", policyLineage: { seed: 7 } },
    expected: refusal("policyLineage.seed must be a non-blank string"),
  },
  {
    name: "a null lineage reads as absent",
    args: { seat: "builder-a", provider: "claude", policyLineage: null },
    expected: accepts(bareSpawn),
  },
  {
    name: "every lineage field at once",
    args: {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      policyLineage: {
        modelId: "opus",
        baseSha: "abc",
        gateHash: "def",
        rulesHash: "ghi",
        seatdHash: "jkl",
        seed: "7",
      },
    },
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      model: "opus",
      labels: {
        episodeLabel: "ep-1",
        "policyLineage.modelId": "opus",
        "policyLineage.baseSha": "abc",
        "policyLineage.gateHash": "def",
        "policyLineage.rulesHash": "ghi",
        "policyLineage.seatdHash": "jkl",
        "policyLineage.seed": "7",
      },
    }),
  },
  {
    name: "a partial lineage maps only the fields sent, and absence is never filled in",
    args: {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      policyLineage: { gateHash: "def" },
    },
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      labels: { episodeLabel: "ep-1", "policyLineage.gateHash": "def" },
    }),
  },
  {
    name: "a blank model takes the lineage's model id",
    args: {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      model: "  ",
      policyLineage: { modelId: "claude-x" },
    },
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      model: "claude-x",
      labels: { episodeLabel: "ep-1", "policyLineage.modelId": "claude-x" },
    }),
  },
  {
    name: "a non-blank model wins over the lineage's model id, which is still a label",
    args: {
      seat: "builder-a",
      provider: "claude",
      episodeLabel: "ep-1",
      model: "opus",
      policyLineage: { modelId: "claude-x" },
    },
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      model: "opus",
      labels: { episodeLabel: "ep-1", "policyLineage.modelId": "claude-x" },
    }),
  },
  {
    name: "a blank model with no lineage stays as sent",
    args: { seat: "builder-a", provider: "claude", model: "  " },
    expected: accepts({ ...bareSpawn, model: "  " }),
  },
  {
    name: "the seat is read before the lineage, so a frame missing both reports the seat",
    args: { policyLineage: { modelId: "opus" } },
    expected: refusal("missing seat"),
  },
];

describe("spawn", () => {
  runRows(VERB_TABLE.spawn.parseArguments, spawnRows);
});
