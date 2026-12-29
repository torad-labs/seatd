import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { CheckObjective, Controller, Endpoint, Exit, Source } from "./program-data.types.ts";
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

/** Starts a worker it stops on exit, then waits for it; the wait's expiry goes to `onExpire`. */
function waiting(onExpire: Exit, expired: readonly Controller[]): Source {
  return {
    name: "supervise",
    initial: {},
    reducers: [],
    awakeables: { reported: {} },
    effects: {
      start: { input: {}, outcomes: { started: {} } },
      halt: { input: {}, outcomes: { halted: {} } },
      review: { input: {}, outcomes: { reviewed: {} } },
    },
    rules: [
      {
        id: "start",
        when: "program.started",
        intent: { kind: "request", action: "start", reads: {}, onExit: [{ action: "halt" }] },
      },
      {
        id: "wait",
        when: "started",
        attaches: ["replacement"],
        intent: { kind: "awakeable", port: "reported", deadlineMs: 10, onExpire },
      },
      { id: "review", when: "reported", intent: { kind: "request", action: "review", reads: {} } },
      { id: "accept", when: "reviewed", intent: { kind: "stop", disposition: "success" } },
      ...expired,
    ],
  };
}

test("a cleanup action that a wait's expiry also requests keeps its outcomes", () => {
  const plan = compile(
    "program",
    waiting({ kind: "request", action: "halt", reads: {} }, [
      { id: "halted", when: "halted", intent: { kind: "stop", disposition: "failure" } },
    ]),
  );
  expect(plan.objective.contract?.effects.halt?.outcomes).toEqual({ halted: {} });
  const unasked = compile("program", waiting({ kind: "stop", disposition: "failure" }, []));
  expect(unasked.objective.contract?.effects.halt).toBeUndefined();
});

test("a port attached only when a wait expires has its producer, and must be declared by that rule", () => {
  const endpointOf = (id: string, actions: readonly string[]): Endpoint => ({
    template: { id, cwd: "/work", workspace: "isolated", argv: [id], adapter: id },
    catalog: { adapter: id, revision: "r1" },
    actions,
    cleanupMs: 10,
  });
  const child: CheckObjective = {
    action: "scan",
    timeoutMs: 100,
    endpoint: endpointOf("scanner", ["scan"]),
  };
  const base = waiting({ kind: "attach", port: "replacement" }, [
    { id: "replaced", when: "replaced", intent: { kind: "stop", disposition: "failure" } },
    { id: "refused", when: "refused", intent: { kind: "stop", disposition: "failure" } },
  ]);
  const attaching: Source = {
    ...base,
    timeoutMs: 1000,
    endpoint: endpointOf("worker", ["start", "halt", "review"]),
    effects: { ...base.effects, replacement: { input: {}, outcomes: { replaced: {}, refused: {} } } },
    extension: {
      maxProposals: 1,
      maxChildren: 1,
      maxActions: 1,
      maxDepth: 1,
      ports: [{ id: "replacement", child, actions: ["scan"], reserveMs: 10 }],
    },
  };
  expect(compile("program", attaching).objective.extension?.ports.map(({ id }) => id)).toEqual([
    "replacement",
  ]);
  const undeclared = attaching.rules.map(({ attaches: _attaches, ...rule }) => rule);
  expect(() => compile("program", { ...attaching, rules: undeclared })).toThrow(
    "undeclared attachment port replacement",
  );
});
