import { expect, test } from "bun:test";
import { accepts, refusal } from "./_verb-argument-rows.ts";
import { VERB_NAMES, VERB_TABLE } from "./verbs.ts";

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

const spawn: typeof VERB_TABLE.spawn.parseArguments = VERB_TABLE.spawn.parseArguments;
const provider = { seat: "builder-a", provider: "claude" };
const episode = { seat: "builder-a", provider: "claude", episodeLabel: "ep-1" };

test("spawn diagnoses seat, provider and environment before interpreting lineage", () => {
  const policyLineage = { modelId: "opus" };
  expect<unknown>(spawn({ seat: 1, policyLineage })).toEqual(refusal("missing seat"));
  expect<unknown>(spawn({ seat: provider.seat, policyLineage })).toEqual(refusal("missing provider"));
  const env = Object.fromEntries([["TORAD_RUN", 1]]);
  expect<unknown>(spawn({ ...provider, env })).toEqual(refusal("env.TORAD_RUN must be a string"));
  expect<unknown>(spawn({ ...provider, policyLineage })).toEqual(
    refusal("policyLineage requires episodeLabel — lineage keys off the episode"),
  );
});

test("legacy spawn defaults are replaced only by supplied fields of the right shape", () => {
  expect<unknown>(spawn({ ...provider, workDir: 7, env: 7, policyLineage: null, labels: null })).toEqual(
    accepts(bareSpawn),
  );
  const options = {
    workDir: "/srv/work",
    extraArgs: ["--model", "opus"],
    env: Object.fromEntries([["TORAD_RUN", "1"]]),
  };
  expect<unknown>(spawn({ ...provider, ...options })).toEqual(accepts({ ...bareSpawn, ...options }));
});

test("lineage is closed and every allowed key requires a nonblank string", () => {
  const read = (policyLineage: Record<string, string | number> | string[]): unknown =>
    spawn({ ...episode, policyLineage });
  expect(read(["opus"])).toEqual(refusal("policyLineage must be an object"));
  expect(read({ modelId: "opus", nope: "x" })).toEqual(refusal("unknown policyLineage field: nope"));
  for (const field of ["modelId", "baseSha", "gateHash", "rulesHash", "seatdHash", "seed"]) {
    const reason = refusal(`policyLineage.${field} must be a non-blank string`);
    expect(read({ [field]: "   " })).toEqual(reason);
    expect(read({ [field]: 7 })).toEqual(reason);
  }
});

test("lineage supplies a missing or blank model but never overwrites an explicit choice", () => {
  const policyLineage = { modelId: "claude-x" };
  const labels = { episodeLabel: "ep-1", "policyLineage.modelId": policyLineage.modelId };
  const chosen = { ...bareSpawn, ...episode, labels };
  expect<unknown>(spawn({ ...provider, model: "  " })).toEqual(accepts({ ...bareSpawn, model: "  " }));
  expect<unknown>(spawn({ ...episode, model: "  ", policyLineage })).toEqual(
    accepts({ ...chosen, model: "claude-x" }),
  );
  expect<unknown>(spawn({ ...episode, model: "opus", policyLineage })).toEqual(
    accepts({ ...chosen, model: "opus" }),
  );
});

test("every verb with a required seat target refuses a missing seat before dispatch", () => {
  const targeted = VERB_NAMES.filter((verb) => {
    const spec = VERB_TABLE[verb];
    return spec.targetArgument === "seat" && spec.isTargetOptional !== true;
  });
  expect(targeted).toContain("write");
  for (const verb of targeted) {
    let reason = "missing seat";
    if (verb === "attach" || verb === "subscribe" || verb === "watch") {
      reason = `${verb} requires seat arg`;
    }
    expect<unknown>(VERB_TABLE[verb].parseArguments({}), verb).toEqual(refusal(reason));
  }
});
