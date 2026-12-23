import { describe, expect, test } from "bun:test";
import { type Args, accepts, refusal } from "./_verb-argument-rows.ts";
import { VERB_TABLE } from "./verbs.ts";

/** The limits a spawn's `labels` are held to, written out so this test pins them. */
const MAX_LABELS = 32;
const KEY_CHARACTER = /^[a-zA-Z0-9._:/-]$/u;
const ONE_LABEL_TOO_MANY = 33;
const MAX_LABEL_KEY_LENGTH = 64;
const MAX_LABEL_VALUE_LENGTH = 1024;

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

const spawn: typeof VERB_TABLE.spawn.parseArguments = VERB_TABLE.spawn.parseArguments;
const parse = (fields: NonNullable<Args>): unknown => spawn(spawnWith(fields));

test("literal argv needs an executable and passes even multiline or shell-like arguments verbatim", () => {
  const seat = "builder-a";
  const extraArgs = ["first\nsecond; > < & ` $(cat brief.md)", '{"settings":"a>b"}'];
  expect<unknown>(spawn({ seat, argv: [] })).toEqual(refusal("argv must contain an executable"));
  expect<unknown>(spawn({ seat, argv: ["./script.sh", ...extraArgs] })).toEqual(
    accepts({ ...bareSpawn, provider: "./script.sh", extraArgs }),
  );
});

test("labels must be an object before a lineage can use them", () => {
  const invalid = refusal("labels must be an object");
  expect(parse({ labels: ["run"] })).toEqual(invalid);
  expect(parse({ labels: "run=1", policyLineage: { seed: "7" } })).toEqual(invalid);
});

test("only the episode label bridges the two formats; other labels do not configure a launch", () => {
  const episodeLabel = "ep-1";
  const labels = {
    run: "nightly-12",
    arm: "b",
    "team/grader:v2": "x",
    "policyLineage.modelId": "claude-x",
    episodeLabel,
  };
  expect(parse({ labels, policyLineage: { seed: "7" } })).toEqual(
    accepts({ ...bareSpawn, episodeLabel, labels: { ...labels, "policyLineage.seed": "7" } }),
  );
  expect(parse({ episodeLabel, labels })).toEqual(accepts({ ...bareSpawn, episodeLabel, labels }));
  expect(parse({ episodeLabel: "ep-2", labels })).toEqual(
    refusal("labels.episodeLabel disagrees with episodeLabel"),
  );
});

test("the label budget is checked before expanding lineage, whose fields must agree with any supplied label", () => {
  const episodeLabel = "ep-1";
  const policyLineage = {
    modelId: "opus",
    baseSha: "abc",
    gateHash: "def",
    rulesHash: "ghi",
    seatdHash: "jkl",
    seed: "7",
  };
  const labels = manyLabels(MAX_LABELS);
  const expanded = Object.fromEntries(
    Object.entries(policyLineage).map(([key, value]) => [`policyLineage.${key}`, value]),
  );
  const expected = accepts({
    ...bareSpawn,
    episodeLabel,
    model: "opus",
    labels: { ...labels, episodeLabel, ...expanded },
  });
  expect(parse({ episodeLabel, labels, policyLineage })).toEqual(expected);
  expect(parse({ episodeLabel, labels: manyLabels(ONE_LABEL_TOO_MANY), policyLineage })).toEqual(
    refusal("labels holds 33 entries, more than 32"),
  );
  for (const key of Object.keys(expanded)) {
    expect(parse({ episodeLabel, policyLineage, labels: { [key]: "conflict" } })).toEqual(
      refusal(`labels.${key} disagrees with ${key}`),
    );
  }
});

test("a new episode rejects either unpaired surrogate at its UTF-16 offset before looking at labels", () => {
  const episodeLabel = "ep-🪑";
  expect(parse({ episodeLabel })).toEqual(accepts({ ...bareSpawn, episodeLabel, labels: { episodeLabel } }));
  for (const orphan of ["\ud800", "\udc00"]) {
    const reason = "holds a lone UTF-16 surrogate at index 5";
    const invalid = episodeLabel + orphan;
    expect(parse({ episodeLabel: invalid, labels: { run: orphan } })).toEqual(
      refusal(`episodeLabel ${reason}`),
    );
    expect(parse({ labels: { episodeLabel: invalid } })).toEqual(refusal(`label episodeLabel ${reason}`));
    expect(parse({ labels: { run: `${orphan}x` } })).toEqual(
      refusal("label run holds a lone UTF-16 surrogate at index 0"),
    );
  }
});

describe("spawn labels", () => {
  test("a label key accepts exactly the documented ASCII alphabet, from one to 64 characters", () => {
    const read = VERB_TABLE.spawn.parseArguments;
    const key = "k".repeat(MAX_LABEL_KEY_LENGTH);
    const labels = { [key]: "x" };
    expect<unknown>(read(spawnWith({ labels }))).toEqual(accepts({ ...bareSpawn, labels }));
    const tooLong = `${key}k`;
    expect<unknown>(read(spawnWith({ labels: { [tooLong]: "x" } }))).toEqual(keyRefusal(tooLong));
    expect<unknown>(read(spawnWith({ labels: { "": "x" } }))).toEqual(keyRefusal(""));
    const asciiSize = 128;
    for (let code = 0; code < asciiSize; code += 1) {
      const character = String.fromCharCode(code);
      const single = { [character]: "x" };
      let expected = keyRefusal(character);
      if (KEY_CHARACTER.test(character)) {
        expected = accepts({ ...bareSpawn, labels: single });
      }
      expect<unknown>(read(spawnWith({ labels: single })), String(code)).toEqual(expected);
    }
  });

  test("label values are non-empty strings bounded in code points, not UTF-16 units", () => {
    const read = VERB_TABLE.spawn.parseArguments;
    const run = "😀".repeat(MAX_LABEL_VALUE_LENGTH);
    expect<unknown>(read(spawnWith({ labels: { run } }))).toEqual(accepts({ ...bareSpawn, labels: { run } }));
    const invalid = refusal("label run must be a string of 1 to 1024 characters");
    expect<unknown>(read(spawnWith({ labels: { run: `${run}a` } }))).toEqual(invalid);
    expect<unknown>(read(spawnWith({ labels: { run: "" } }))).toEqual(invalid);
    expect<unknown>(read(spawnWith({ labels: { run: false } }))).toEqual(invalid);
  });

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
