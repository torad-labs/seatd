import { expect, test } from "bun:test";
import { CompilerError, compile } from "./_compiler.ts";
import { cap } from "./bindings.ts";
import type { BindingRule } from "./capability-data.types.ts";
import { bindingRules } from "./signal-profile.policy.ts";

const missingCode = /grader\.verified.*code:string/u;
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
      outcomes: {
        verified: {
          subject: "string",
          code: "string",
          split: "string",
          suite: "string",
          applied: "string",
          proposed: "string",
          unassisted: "boolean",
          baselineClean: "boolean",
          completeContributors: "boolean",
        },
      },
    },
  },
} as const;
const timeout = 10_000;

test("an observation is pinned to its provider's declared evidence port", () => {
  const binding = cap.program("grader", { ...launch, signals: [observation] });
  const { endpoint } = binding.declaration;
  if (!endpoint) {
    throw new Error("Expected a bound endpoint");
  }
  expect(compile("pin", endpoint, timeout).signals).toEqual([observation]);
  expect(() => cap.program("other", { ...launch, signals: [observation] })).toThrow();
  expect(() => cap.program("grader", { ...launch, signals: [{ ...observation, on: "unknown" }] })).toThrow();
  const malformed = JSON.parse(JSON.stringify(endpoint));
  malformed.signals[0].credit.via = "latest";
  expect(() => compile("pin", malformed, timeout)).toThrow(CompilerError);
});

test("malformed profile declarations cannot introduce grants, executable values or invalid weights", () => {
  const weighted = { ...observation.credit, policy: "weighted@1" };
  for (const raw of [
    null,
    "inspection",
    [null],
    [observation, observation],
    [{ ...observation, fields: ["private"] }],
    [{ ...observation, values: { pass: 1 } }],
    [{ ...observation, credit: { ...weighted, weights: { a: -1 } } }],
    [{ ...observation, credit: { ...weighted, weights: { a: 0 } } }],
    [{ ...observation, credit: { ...weighted, weights: { a: 1 }, reader: "other" } }],
  ]) {
    expect(() => compile("signals", "grader", raw)).toThrow(CompilerError);
  }
  // JSON would erase the callback and turn NaN into null.
  for (const raw of [
    [{ ...observation, translate: { clean: () => true } }],
    [{ ...observation, credit: { ...weighted, weights: { a: Number.NaN } } }],
  ]) {
    expect(() => bindingRules("grader", raw)).toThrow();
  }
});

test("a JSON objective cannot bind a profile to a port absent from the approved effect contract", () => {
  const binding = cap.program("grader", { ...launch, signals: [observation] });
  const objective = {
    action: "grader.inspect",
    timeoutMs: timeout,
    caps: [binding.declaration],
    contract: {
      scope: "document",
      limit: 1,
      proof: "verified",
      effects: { "grader.inspect": launch.actions.inspect },
    },
  };
  expect(() => compile("observations", objective)).not.toThrow();
  const missing = {
    ...objective.contract,
    effects: { "grader.inspect": { input: {}, outcomes: { verified: {} } } },
  };
  expect(() => compile("observations", { ...objective, contract: missing })).toThrow(CompilerError);
});

test("each binding outcome declares required evidence while defaulting omitted attestations", () => {
  const ordinary = { subject: "string", code: "string", suite: "string" } as const;
  const ordinaryEffects = { inspect: { input: {}, outcomes: { verified: ordinary } } };
  expect(
    compile("binding", "grader", { ...launch, actions: ordinaryEffects, signals: [observation] }).endpoint
      ?.signals,
  ).toEqual([observation]);

  const missingRequired = { subject: "string", suite: "string" } as const;
  const incompleteEffects = { inspect: { input: {}, outcomes: { verified: missingRequired } } };
  expect(() =>
    compile("binding", "grader", { ...launch, actions: incompleteEffects, signals: [observation] }),
  ).toThrow(missingCode);

  const unpairedPatch = { ...ordinary, applied: "string" } as const;
  expect(() =>
    compile("signals", "grader", [observation], { check: { outcomes: { verified: unpairedPatch } } }),
  ).toThrow("proposed:string");

  const transfer = { ...observation, credit: { ...observation.credit, policy: "transfer@1" } } as const;
  expect(() => compile("binding", "grader", { ...launch, signals: [transfer] })).toThrow("comparison:string");
  const weighted = {
    ...observation,
    credit: { ...observation.credit, policy: "weighted@1", weights: { $subject: 3, $contributor: 1 } },
  } as const;
  expect(() => compile("binding", "grader", { ...launch, signals: [weighted] })).toThrow(
    "contributor:string",
  );
  const wrong = { ...launch.actions.inspect.outcomes.verified, baselineClean: "string" } as const;
  expect(() =>
    compile("signals", "grader", [observation], { check: { outcomes: { verified: wrong } } }),
  ).toThrow("baselineClean:boolean");
});
