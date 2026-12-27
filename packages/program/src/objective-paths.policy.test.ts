import { expect, test } from "bun:test";
import type { CheckObjective, Source } from "./program-data.types.ts";
import { compileProgram, deriveObjective, isProofEvent, verifyReactions } from "./reactions.policy.ts";

const source: Source = {
  name: "publish",
  initial: {},
  reducers: [],
  limit: 2,
  effects: {
    catalog: { input: {}, outcomes: { Listed: {} } },
    inspect: { input: {}, outcomes: { Clean: {}, Manual: {}, Rejected: {} } },
  },
  emits: { Candidate: {}, Ready: {}, Published: {} },
  rules: [
    { id: "start", when: "program.started", intent: { kind: "emit", port: "Candidate" } },
    { id: "copy", when: "Candidate", intent: { kind: "emit", port: "Ready" } },
    { id: "inspect", when: "Ready", intent: { kind: "request", action: "inspect", reads: {} } },
    { id: "accept", when: "Clean", intent: { kind: "stop", disposition: "success" } },
    { id: "manual", when: "Manual", intent: { kind: "request", action: "catalog", reads: {} } },
    { id: "listed", when: "Listed", intent: { kind: "emit", port: "Published" } },
    { id: "publish", when: "Published", intent: { kind: "stop", disposition: "graduated" } },
    { id: "reject", when: "Rejected", intent: { kind: "stop", disposition: "failure" } },
  ],
};

test("initial emits cannot make the first declared downstream effect the launch action", () => {
  const plan = compileProgram(source);
  const reversed = compileProgram({
    ...source,
    rules: source.rules.toReversed(),
    effects: Object.fromEntries(Object.entries(source.effects ?? {}).reverse()),
  });
  expect(plan.objective.action).toBe("inspect");
  expect(reversed.objective.action).toBe("inspect");
  for (const candidate of [plan, reversed]) {
    expect(candidate.objective.contract?.proof).toBe("Clean");
    expect(candidate.objective.contract?.proofAlternatives).toEqual(["Published"]);
    expect(isProofEvent(candidate.objective.contract, "Published")).toBe(true);
    expect(isProofEvent(candidate.objective.contract, "Rejected")).toBe(false);
    expect(verifyReactions(JSON.parse(JSON.stringify(candidate)), candidate.objective)).toEqual(candidate);
  }
  expect(() => compileProgram(source, { ...plan.objective, action: "catalog" })).toThrow(
    "Unexpected initial action",
  );
});

test("an unconnected successful controller cannot lend its action to an internal emit cycle", () => {
  const disconnected: Source = {
    ...source,
    rules: source.rules.map((rule) =>
      rule.when === "Ready" ? { ...rule, intent: { kind: "emit", port: "Candidate" } } : rule,
    ),
  };
  expect(() => deriveObjective(disconnected)).toThrow("expected a declared action");
});

test("caller proof and deletion checks apply separately to each successful terminal", () => {
  const original = deriveObjective(source);
  if (!original.contract) throw new Error("Expected a contract");
  const { proofAlternatives: _alternatives, ...contract } = original.contract;
  const single: CheckObjective = { ...original, contract };
  expect(() => compileProgram(source, single)).toThrow("Published: missing independent proof");
  expect(() => verifyReactions(compileProgram(source), single)).toThrow("missing independent proof");
  const removed: Source = {
    ...source,
    rules: source.rules.map((rule) =>
      rule.when === "Published" ? { ...rule, intent: { kind: "stop", disposition: "failure" } } : rule,
    ),
  };
  const weaker = compileProgram(removed);
  expect(isProofEvent(weaker.objective.contract, "Published")).toBe(false);
  expect(() => verifyReactions(weaker, original)).toThrow("proof unreachable within budget: Published");
  expect(() =>
    compileProgram(source, { ...original, contract: { ...contract, proofAlternatives: ["Clean"] } }),
  ).toThrow("duplicate proof");
  const shortcut: Source = {
    ...source,
    rules: source.rules.map((rule) =>
      rule.when === "Ready"
        ? {
            ...rule,
            intent: {
              kind: "match",
              branches: [
                {
                  guard: {
                    op: "eq",
                    left: { op: "event", path: ["subject"] },
                    right: { op: "lit", value: "fast" },
                  },
                  intent: { kind: "emit", port: "Published" },
                },
                { intent: { kind: "request", action: "inspect", reads: {} } },
              ],
            },
          }
        : rule,
    ),
  };
  expect(() => compileProgram(shortcut, original)).toThrow(
    "program.started → Candidate → Ready → Published: missing independent proof",
  );
});

test("a conditional start records an actual reachable action regardless of effect order", () => {
  const conditional: Source = {
    ...source,
    rules: source.rules.map((rule) =>
      rule.when === "program.started"
        ? {
            ...rule,
            intent: {
              kind: "match",
              branches: [
                {
                  guard: {
                    op: "eq",
                    left: { op: "event", path: ["subject"] },
                    right: { op: "lit", value: "quick" },
                  },
                  intent: { kind: "request", action: "catalog", reads: {} },
                },
                {
                  intent:
                    rule.intent.kind === "emit" ? rule.intent : { kind: "stop", disposition: "failure" },
                },
              ],
            },
          }
        : rule,
    ),
  };
  expect(compileProgram(conditional).objective.action).toBe("catalog");
});
