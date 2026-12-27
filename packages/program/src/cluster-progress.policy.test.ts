import { expect, test } from "bun:test";
import { compile } from "./_compiler.ts";
import type { CheckObjective, ClusterSpec, Route, Source } from "./program-data.types.ts";

const prepare = "a.prepare";
const target = "b.prepare";
const finish = "b.finish";
const redirect: Route = { action: prepare, intercept: target };
const veto: Route = { action: target, forbid: true, refusal: "Denied" };
const service = { kind: "service", mode: "shared-service", revision: "1", capacity: 1, queue: 1 } as const;
const budget = { maxActions: 1, timeoutMs: 100 };
const member: ClusterSpec = { name: "sink", caps: ["b"], drainOrder: ["b"], wires: [], budget };
const prepared = "Prepared";
const denied = "Denied";
const finished = "Finished";
const outcomes = { [prepared]: {}, [denied]: {} };
const objective: CheckObjective = {
  action: prepare,
  timeoutMs: 200,
  routes: [redirect],
  caps: [
    { ...service, id: "a", actions: ["prepare"] },
    { ...service, id: "b", actions: ["prepare", "finish"] },
  ],
  clusters: [{ name: "origin", caps: ["a"], drainOrder: ["a"], wires: [], budget }, member],
  contract: {
    scope: "job",
    proof: "Finished",
    limit: 2,
    effects: {
      [prepare]: { input: {}, outcomes, cap: "a" },
      [target]: { input: {}, outcomes, cap: "b" },
      [finish]: { input: {}, outcomes: { [finished]: {} }, cap: "b" },
    },
  },
};

function job(next: "Prepared" | "Denied"): Source {
  let failed = "Prepared";
  if (next === "Prepared") {
    failed = "Denied";
  }
  return {
    name: "job",
    initial: {},
    reducers: [],
    rules: [
      { id: "open", when: "program.started", intent: { kind: "request", action: prepare, reads: {} } },
      { id: "finish", when: next, intent: { kind: "request", action: finish, reads: {} } },
      { id: "failed", when: failed, intent: { kind: "stop", disposition: "failure" } },
      { id: "done", when: "Finished", intent: { kind: "stop", disposition: "success" } },
    ],
  };
}

test("a root rule spends the redirected member's allowance before finish", () => {
  const affordable = { ...member, budget: { ...budget, maxActions: 2 } };
  expect(compile("program", job("Prepared"), { ...objective, clusters: [affordable] }).clusters).toEqual([
    affordable,
  ]);
  expect(() => compile("program", job("Prepared"), objective)).toThrow(
    "CLUSTER_BUDGET: finish → b.finish exceeds sink",
  );
});

test("a veto along the pinned route can reach only the contracted refusal", () => {
  const forbidden = { ...objective, routes: [redirect, veto] };
  expect(() => compile("program", job("Prepared"), forbidden)).toThrow("CLUSTER_BUDGET: no affordable route");
  expect(() =>
    compile("program", job("Denied"), {
      ...forbidden,
      clusters: [{ ...member, ruleIds: ["open"] }],
    }),
  ).not.toThrow();
});
