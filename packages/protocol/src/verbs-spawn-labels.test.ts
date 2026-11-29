import { describe, expect, test } from "bun:test";
import { type Args, accepts, type Row, refusal, runRows } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

/** The limits a spawn's `labels` are held to, written out so this test pins them. */
const MAX_LABELS = 32;
const ONE_LABEL_TOO_MANY = 33;
const MAX_LABEL_KEY_LENGTH = 64;
const ONE_PAST_MAX_LABEL_KEY_LENGTH = 65;
const MAX_LABEL_VALUE_LENGTH = 1024;
const ONE_PAST_MAX_LABEL_VALUE_LENGTH = 1025;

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
function spawnWith(fields: Readonly<Record<string, NonNullable<Args>[string]>>): Args {
  return { seat: "builder-a", provider: "claude", ...fields };
}
/** `count` labels named `k0`, `k1` and so on, each valued `v`. */
function manyLabels(count: number): Readonly<Record<string, string>> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, "v"]));
}
function keyRefusal(key: string): unknown {
  return refusal(
    `label key ${JSON.stringify(key)} is not 1 to 64 letters, digits, '.', '_', '-', ':' or '/'`,
  );
}

const labelRows: readonly Row[] = [
  {
    name: "literal argv carries a relative executable, multiline brief and shell punctuation unchanged",
    args: {
      seat: "builder-a",
      argv: ["./script.sh", "first\nsecond; > < & ` $(cat brief.md)", '{"settings":"a>b"}'],
    },
    expected: accepts({
      ...bareSpawn,
      provider: "./script.sh",
      extraArgs: ["first\nsecond; > < & ` $(cat brief.md)", '{"settings":"a>b"}'],
    }),
  },
  {
    name: "argv needs an executable",
    args: { seat: "builder-a", argv: [] },
    expected: refusal("argv must contain an executable"),
  },

  {
    name: "labels as sent are carried through, opaque",
    args: spawnWith({ labels: { run: "nightly-12", arm: "b", "team/grader:v2": "x" } }),
    expected: accepts({ ...bareSpawn, labels: { run: "nightly-12", arm: "b", "team/grader:v2": "x" } }),
  },
  {
    name: "null labels read as absent",
    args: spawnWith({ labels: null }),
    expected: accepts(bareSpawn),
  },
  {
    name: "labels that are a string are refused",
    args: spawnWith({ labels: "run=1" }),
    expected: refusal("labels must be an object"),
  },
  {
    name: "labels that are an array are refused",
    args: spawnWith({ labels: ["run"] }),
    expected: refusal("labels must be an object"),
  },
  {
    name: "32 labels are accepted",
    args: spawnWith({ labels: manyLabels(MAX_LABELS) }),
    expected: accepts({ ...bareSpawn, labels: manyLabels(MAX_LABELS) }),
  },
  {
    name: "33 labels are refused",
    args: spawnWith({ labels: manyLabels(ONE_LABEL_TOO_MANY) }),
    expected: refusal("labels holds 33 entries, more than 32"),
  },
  {
    name: "a label key with a space is refused, named",
    args: spawnWith({ labels: { "a b": "x" } }),
    expected: keyRefusal("a b"),
  },
  {
    name: "an empty label key is refused",
    args: spawnWith({ labels: { "": "x" } }),
    expected: keyRefusal(""),
  },
  {
    name: "a 64-character label key is accepted",
    args: spawnWith({ labels: { ["k".repeat(MAX_LABEL_KEY_LENGTH)]: "x" } }),
    expected: accepts({ ...bareSpawn, labels: { ["k".repeat(MAX_LABEL_KEY_LENGTH)]: "x" } }),
  },
  {
    name: "a 65-character label key is refused",
    args: spawnWith({ labels: { ["k".repeat(ONE_PAST_MAX_LABEL_KEY_LENGTH)]: "x" } }),
    expected: keyRefusal("k".repeat(ONE_PAST_MAX_LABEL_KEY_LENGTH)),
  },
  {
    name: "a label value that is not a string is refused, named",
    args: spawnWith({ labels: { seed: 7 } }),
    expected: refusal("label seed must be a string of 1 to 1024 characters"),
  },
  {
    name: "an empty label value is refused",
    args: spawnWith({ labels: { run: "" } }),
    expected: refusal("label run must be a string of 1 to 1024 characters"),
  },
  {
    name: "a label value of 1025 characters is refused",
    args: spawnWith({ labels: { run: "x".repeat(ONE_PAST_MAX_LABEL_VALUE_LENGTH) } }),
    expected: refusal("label run must be a string of 1 to 1024 characters"),
  },
  {
    name: "a label value of 1024 characters outside the BMP is accepted, counted in characters",
    args: spawnWith({ labels: { run: "😀".repeat(MAX_LABEL_VALUE_LENGTH) } }),
    expected: accepts({ ...bareSpawn, labels: { run: "😀".repeat(MAX_LABEL_VALUE_LENGTH) } }),
  },
  {
    name: "labels.episodeLabel alone is the episode label",
    args: spawnWith({ labels: { episodeLabel: "ep-1" } }),
    expected: accepts({ ...bareSpawn, episodeLabel: "ep-1", labels: { episodeLabel: "ep-1" } }),
  },
  {
    name: "episodeLabel and labels.episodeLabel may both be sent when they agree",
    args: spawnWith({ episodeLabel: "ep-1", labels: { episodeLabel: "ep-1" } }),
    expected: accepts({ ...bareSpawn, episodeLabel: "ep-1", labels: { episodeLabel: "ep-1" } }),
  },
  {
    name: "episodeLabel and labels.episodeLabel that disagree are refused",
    args: spawnWith({ episodeLabel: "ep-1", labels: { episodeLabel: "ep-2" } }),
    expected: refusal("labels.episodeLabel disagrees with episodeLabel"),
  },
  {
    name: "labels.episodeLabel satisfies the lineage's need for an episode label",
    args: spawnWith({ labels: { episodeLabel: "ep-1" }, policyLineage: { seed: "7" } }),
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      labels: { episodeLabel: "ep-1", "policyLineage.seed": "7" },
    }),
  },
  {
    name: "a lineage field and its label that disagree are refused",
    args: spawnWith({
      episodeLabel: "ep-1",
      labels: { "policyLineage.seed": "8" },
      policyLineage: { seed: "7" },
    }),
    expected: refusal("labels.policyLineage.seed disagrees with policyLineage.seed"),
  },
  {
    name: "a policyLineage.modelId sent only in labels is a label like any other and sets no model",
    args: spawnWith({ labels: { "policyLineage.modelId": "claude-x" } }),
    expected: accepts({ ...bareSpawn, labels: { "policyLineage.modelId": "claude-x" } }),
  },
  {
    name: "the bound counts labels as sent, so 32 labels and a whole protocol 1 lineage merge to 39",
    args: spawnWith({
      episodeLabel: "ep-1",
      labels: manyLabels(MAX_LABELS),
      policyLineage: {
        modelId: "opus",
        baseSha: "abc",
        gateHash: "def",
        rulesHash: "ghi",
        seatdHash: "jkl",
        seed: "7",
      },
    }),
    expected: accepts({
      ...bareSpawn,
      episodeLabel: "ep-1",
      model: "opus",
      labels: {
        ...manyLabels(MAX_LABELS),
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
    name: "labels are read before the lineage, so a frame wrong in both reports the labels",
    args: spawnWith({ labels: "run=1", policyLineage: { seed: "7" } }),
    expected: refusal("labels must be an object"),
  },
];

// A new episode's label holds no lone surrogate, which the daemon's store would read back as three U+FFFD.
const loneSurrogateRows: readonly Row[] = [
  {
    name: "a top-level episodeLabel holding a lone surrogate is refused, placed rather than echoed",
    args: spawnWith({ episodeLabel: "ep-\ud800" }),
    expected: refusal("episodeLabel holds a lone UTF-16 surrogate at index 3"),
  },
  {
    name: "a top-level episodeLabel holding a surrogate pair is accepted",
    args: spawnWith({ episodeLabel: "ep-🪑" }),
    expected: accepts({ ...bareSpawn, episodeLabel: "ep-🪑", labels: { episodeLabel: "ep-🪑" } }),
  },
  {
    name: "labels.episodeLabel holding a lone surrogate is refused",
    args: spawnWith({ labels: { episodeLabel: "ep-\ud800" } }),
    expected: refusal("label episodeLabel holds a lone UTF-16 surrogate at index 3"),
  },
  {
    name: "any other label value holding a lone surrogate is refused, named",
    args: spawnWith({ labels: { run: "\udc00x" } }),
    expected: refusal("label run holds a lone UTF-16 surrogate at index 0"),
  },
  {
    name: "the top-level episodeLabel is read before labels, so a frame wrong in both reports it",
    args: spawnWith({ episodeLabel: "\ud800", labels: { run: "\ud800" } }),
    expected: refusal("episodeLabel holds a lone UTF-16 surrogate at index 0"),
  },
];

describe("spawn labels", () => {
  runRows(VERB_TABLE.spawn.parseArguments, labelRows);
  runRows(VERB_TABLE.spawn.parseArguments, loneSurrogateRows);

  test("a kill naming a label that holds a lone surrogate still parses, since a kill makes no episode", () => {
    expect<unknown>(VERB_TABLE.kill.parseArguments({ seat: "builder-a", episodeLabel: "ep-\ud800" })).toEqual(
      accepts({ seat: "builder-a", episodeLabel: "ep-\ud800" }),
    );
  });

  test("a __proto__ label stays an own key and never reaches the map's prototype", () => {
    const args: Args = JSON.parse('{"seat":"builder-a","provider":"claude","labels":{"__proto__":"x"}}');
    const parsed = VERB_TABLE.spawn.parseArguments(args);
    if (!parsed.ok) {
      throw new Error(parsed.error.reason);
    }
    const { labels } = parsed.value;
    expect(Object.getPrototypeOf(labels)).toBe(Object.prototype);
    expect(Object.entries(labels)).toEqual([["__proto__", "x"]]);
  });
});
