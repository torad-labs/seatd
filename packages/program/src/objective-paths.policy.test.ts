import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { CheckObjective, Source } from "./program-data.types.ts";
import { isProofEvent, verifyReactions } from "./reactions.policy.ts";

const source: Source = {
  name: "publish",
  initial: {},
  reducers: [],
  limit: 2,
  effects: {
    catalog: { input: {}, outcomes: { listed: {} } },
    inspect: { input: {}, outcomes: { clean: {}, manual: {}, rejected: {} } },
  },
  emits: { candidate: {}, ready: {}, published: {} },
  rules: [
    { id: "start", when: "program.started", intent: { kind: "emit", port: "candidate" } },
    { id: "copy", when: "candidate", intent: { kind: "emit", port: "ready" } },
    { id: "inspect", when: "ready", intent: { kind: "request", action: "inspect", reads: {} } },
    { id: "accept", when: "clean", intent: { kind: "stop", disposition: "success" } },
    { id: "manual", when: "manual", intent: { kind: "request", action: "catalog", reads: {} } },
    { id: "listed", when: "listed", intent: { kind: "emit", port: "published" } },
    { id: "publish", when: "published", intent: { kind: "stop", disposition: "graduated" } },
    { id: "reject", when: "rejected", intent: { kind: "stop", disposition: "failure" } },
  ],
};

test("initial emits cannot make the first declared downstream effect the launch action", () => {
  const plan = compile("program", source);
  const reversed = compile("program", {
    ...source,
    rules: source.rules.toReversed(),
    effects: Object.fromEntries(Object.entries(source.effects ?? {}).reverse()),
  });
  expect(plan.objective.action).toBe("inspect");
  expect(reversed.objective.action).toBe("inspect");
  for (const candidate of [plan, reversed]) {
    expect(candidate.objective.contract?.proof).toBe("clean");
    expect(candidate.objective.contract?.proofAlternatives).toEqual(["published"]);
    expect(isProofEvent(candidate.objective.contract, "published")).toBe(true);
    expect(isProofEvent(candidate.objective.contract, "rejected")).toBe(false);
    expect(verifyReactions(JSON.parse(JSON.stringify(candidate)), candidate.objective)).toEqual(candidate);
  }
  expect(() => compile("program", source, { ...plan.objective, action: "catalog" })).toThrow(
    "Unexpected initial action",
  );
});

test("an unconnected successful controller cannot lend its action to an internal emit cycle", () => {
  const disconnected: Source = {
    ...source,
    rules: source.rules.map((rule) => {
      if (rule.when === "ready") {
        return { ...rule, intent: { kind: "emit", port: "candidate" } };
      }
      return rule;
    }),
  };
  expect(() => compile("objective", disconnected)).toThrow("expected a declared action");
});

test("caller proof and deletion checks apply separately to each successful terminal", () => {
  const original = compile("objective", source);
  if (!original.contract) {
    throw new Error("Expected a contract");
  }
  const { proofAlternatives: _alternatives, ...contract } = original.contract;
  const single: CheckObjective = { ...original, contract };
  expect(() => compile("program", source, single)).toThrow("published: missing independent proof");
  expect(() => verifyReactions(compile("program", source), single)).toThrow("missing independent proof");
  const removed: Source = {
    ...source,
    rules: source.rules.map((rule) => {
      if (rule.when === "published") {
        return { ...rule, intent: { kind: "stop", disposition: "failure" } };
      }
      return rule;
    }),
  };
  const weaker = compile("program", removed);
  expect(isProofEvent(weaker.objective.contract, "published")).toBe(false);
  expect(() => verifyReactions(weaker, original)).toThrow("proof unreachable within budget: published");
  expect(() =>
    compile("program", source, { ...original, contract: { ...contract, proofAlternatives: ["clean"] } }),
  ).toThrow("duplicate proof");
  const shortcut: Source = {
    ...source,
    rules: source.rules.map((rule) => {
      if (rule.when === "ready") {
        return {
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
                intent: { kind: "emit", port: "published" },
              },
              { intent: { kind: "request", action: "inspect", reads: {} } },
            ],
          },
        };
      }
      return rule;
    }),
  };
  expect(() => compile("program", shortcut, original)).toThrow(
    "program.started → candidate → ready → published: missing independent proof",
  );
});

test("a conditional start records an actual reachable action regardless of effect order", () => {
  const conditional: Source = {
    ...source,
    rules: source.rules.map((rule) => {
      if (rule.when === "program.started" && rule.intent.kind === "emit") {
        return {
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
              { intent: rule.intent },
            ],
          },
        };
      }
      return rule;
    }),
  };
  expect(compile("program", conditional).objective.action).toBe("catalog");
});
