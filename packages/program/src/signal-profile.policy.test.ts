import { expect, test } from "bun:test";
import { cap } from "./bindings.ts";
import { pin } from "./endpoint.policy.ts";
import { type BindingRule, bindingRules, checkObservations } from "./signal-profile.policy.ts";

const observation: BindingRule = {
  issuer: "grader",
  on: "verified",
  suite: "format@1",
  label: "format@1",
  translate: { clean: "pass", invalid: "loss" },
  values: { pass: 1, loss: 0 },
  credit: { via: "operation.decision", role: "author", policy: "isolated@1" },
};
const launch = {
  cmd: ["formatter"],
  actions: {
    inspect: {
      input: {},
      outcomes: { verified: { subject: "string", code: "string", split: "string", suite: "string" } },
    },
  },
} as const;
const timeout = 10_000;

test("an observation is pinned to its provider's declared evidence port", () => {
  const binding = cap.program("grader", { ...launch, signals: [observation] });
  const endpoint = binding.declaration.endpoint;
  if (!endpoint) {
    throw new Error("Expected a bound endpoint");
  }
  expect(pin(endpoint, timeout).signals).toEqual([observation]);
  expect(() => cap.program("other", { ...launch, signals: [observation] })).toThrow();
  expect(() => cap.program("grader", { ...launch, signals: [{ ...observation, on: "unknown" }] })).toThrow();
  const malformed = JSON.parse(JSON.stringify(endpoint));
  malformed.signals[0].credit.via = "latest";
  expect(() => pin(malformed, timeout)).toThrow();
});

test("malformed profile declarations cannot introduce grants, executable values or invalid weights", () => {
  const weighted = { ...observation.credit, policy: "weighted@1" };
  for (const raw of [
    null, "inspection", [null], [observation, observation], [{ ...observation, fields: ["private"] }],
    [{ ...observation, values: { pass: 1 } }], [{ ...observation, translate: { clean: () => true } }],
    [{ ...observation, credit: { ...weighted, weights: { a: -1 } } }],
    [{ ...observation, credit: { ...weighted, weights: { a: 0 } } }],
    [{ ...observation, credit: { ...weighted, weights: { a: Number.NaN } } }],
    [{ ...observation, credit: { ...weighted, weights: { a: 1 }, reader: "other" } }],
  ]) {
    expect(() => bindingRules("grader", raw)).toThrow();
  }
});

test("a JSON objective cannot bind a profile to a port absent from the approved effect contract", () => {
  const binding = cap.program("grader", { ...launch, signals: [observation] });
  const objective = {
    action: "grader.inspect", timeoutMs: timeout, caps: [binding.declaration],
    contract: { scope: "document", limit: 1, proof: "verified", effects: { "grader.inspect": launch.actions.inspect } },
  };
  expect(() => checkObservations(objective)).not.toThrow();
  const missing = { ...objective.contract, effects: { "grader.inspect": { input: {}, outcomes: { verified: {} } } } };
  expect(() => checkObservations({ ...objective, contract: missing })).toThrow();
});
