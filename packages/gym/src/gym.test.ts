import { expect, test } from "bun:test";
import { compileProgram, simulateBatch, verifyBatch, verifyReactions } from "@seatd/program/reactions";
import { transition } from "./_exercise.ts";
import {
  interactive,
  member,
  native,
  type Project,
  type Receipt,
  type Recipe,
  results,
  type Slot,
  type Trial,
  validReceipt,
  wrap,
} from "./gym.ts";

const trial: Trial = {
  id: "first",
  caseId: "amber",
  attempt: "a",
  seed: "seed",
  worldVersion: "world.v1",
  evidenceVersion: "schema.v1",
};

const recipe: Recipe = {
  name: "sample",
  trials: [trial],
  capacity: 1,
  maxSteps: 2,
  timeoutMs: 1000,
  endpoint: {
    template: {
      id: "example",
      cwd: "/tmp",
      workspace: "isolated",
      argv: ["example"],
      adapter: "example",
    },
    catalog: { adapter: "example", revision: "v1" },
    actions: ["episode"],
    cleanupMs: 100,
  },
};

const live: Recipe = { ...recipe, endpoint: { ...recipe.endpoint, actions: ["reset", "step"] } };

function first(project: Project): Slot {
  const [slot] = project.batch.slots;
  if (!slot) {
    throw new Error("Missing trial");
  }
  return slot;
}

function loss(slot: Slot): Receipt {
  return {
    ...slot,
    evidence: "record.v1",
    observationVersion: "last",
    end: "terminated",
    cleaned: true,
    reward: 0,
  };
}

test("native and interactive episodes share identity, terminal evidence and a valid loss", () => {
  const single = native(recipe);
  const turns = interactive(live);
  expect(turns.batch.slots).toEqual(single.batch.slots);
  const receipt = loss(first(single));
  expect(results(turns.batch, [receipt])).toEqual([receipt]);
  expect(results(single.batch, [receipt])).toEqual([receipt]);
  const nativeProof = single.objective.contract?.effects.episode?.outcomes.closed;
  expect(nativeProof).toEqual({ evidence: "string", observationVersion: "string", end: "string" });
  expect(turns.objective.contract?.effects.step?.outcomes.closed).toEqual({
    ...nativeProof,
    epoch: "string",
  });
});

test("wrapped projects admit as ordinary managed batches with different action budgets", () => {
  for (const project of [native(recipe), interactive(live)]) {
    const { source, objective, batch } = project;
    const plan = compileProgram(wrap("outer", source), objective);
    const restored = verifyReactions(JSON.parse(JSON.stringify(plan)), objective);
    expect(verifyBatch(restored, batch)).toEqual(batch);
    const demand = { id: trial.id, durationMs: 1, requests: batch.maxActions + 1 };
    expect(simulateBatch(restored, batch, [demand])[0]?.disposition).toBe("exhausted");
  }
  expect(native(recipe).batch.maxActions).toBe(1);
  expect(interactive(live).batch.maxActions).toBe(live.maxSteps + 1);
});

test("an unclean reset cannot advance and the next step keeps the reset epoch", () => {
  const { source, objective } = interactive(live);
  const plan = compileProgram(source, objective);
  expect(plan.bank.unclean).toHaveProperty("intent", { kind: "stop", disposition: "failure" });
  const rules = [...source.reducers, ...source.rules];
  const ready = { epoch: "current", observationVersion: "first", goalAlreadyMet: false };
  const refused = { kind: "emit", port: "lesson.observationRejected" };
  for (const change of [{ goalAlreadyMet: true }, { epoch: "" }, { observationVersion: "" }]) {
    expect(transition({ rules }, source.initial, "ready", { ...ready, ...change }).intent).toMatchObject(
      refused,
    );
  }
  const firstStep = transition({ rules }, source.initial, "ready", ready);
  expect(firstStep.intent).toMatchObject({ action: "step" });
  const next = { epoch: ready.epoch, observationVersion: "second" };
  const advanced = transition({ rules }, firstStep.state, "advanced", next);
  expect(advanced.intent).toMatchObject({
    kind: "request",
    action: "step",
    reads: { subject: "subject", epoch: "epoch", observationVersion: "observationVersion" },
  });
  for (const stale of [ready, next, { epoch: "old", observationVersion: "last" }]) {
    expect(transition({ rules }, advanced.state, "advanced", stale).intent).toMatchObject(refused);
    expect(transition({ rules }, advanced.state, "closed", stale).intent).toMatchObject(refused);
  }
  const closed = { epoch: ready.epoch, observationVersion: "last", evidence: "receipt", end: "terminated" };
  expect(transition({ rules }, advanced.state, "closed", closed).intent).toMatchObject({
    disposition: "success",
  });
});

test("the same slot cannot absorb another case, stale version or late attempt", () => {
  const { batch } = native(recipe);
  for (const change of [
    { caseId: "blue" },
    { attempt: "b" },
    { worldVersion: "world.v2" },
    { evidenceVersion: "schema.v2" },
  ]) {
    const foreign = first(native({ ...recipe, trials: [{ ...trial, ...change }] }));
    expect(member(batch, foreign)).toBe(false);
    expect(() => results(batch, [loss(foreign)])).toThrow("Invalid receipt");
  }
});

test("a missing grade or incomplete proof does not become a loss", () => {
  const slot = first(native(recipe));
  const receipt = loss(slot);
  expect(validReceipt(slot, receipt)).toBe(true);
  expect(validReceipt(slot, null)).toBe(false);
  expect(validReceipt(slot, Object.assign([], receipt))).toBe(false);
  const invalid = [{ reward: undefined }, { reward: Number.NaN }, { cleaned: false }, { evidence: "" }];
  for (const change of invalid) {
    expect(validReceipt(slot, { ...receipt, ...change })).toBe(false);
  }
});

test("a repeated receipt cannot fill a missing trial and arrival order does not change the view", () => {
  const second = { ...trial, id: "second" };
  const { batch } = native({ ...recipe, trials: [trial, second] });
  const rows = batch.slots.map(loss);
  expect(results(batch, rows.toReversed())).toEqual(rows);
  expect(() => results(batch, rows.slice(1))).toThrow("one receipt");
  expect(() => results(batch, rows.slice(1).concat(rows.slice(1)))).toThrow("one receipt");
  expect(() => native({ ...recipe, trials: [trial, trial] })).toThrow("duplicate trial");
});

test("reject empty trials and interactive limits beyond the workflow request budget", () => {
  expect(() => native({ ...recipe, trials: [] })).toThrow("bounded");
  expect(() => interactive({ ...live, maxSteps: 0 })).toThrow("bounded");
  expect(() => interactive({ ...live, maxSteps: Number.MAX_SAFE_INTEGER })).toThrow("bounded");
});
