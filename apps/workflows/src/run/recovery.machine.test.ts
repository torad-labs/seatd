import { expect, test } from "bun:test";
import type { WorkflowNode } from "@seatd/workflow/plan";
import { planOf, running, STEP, WAIT, worker } from "./_fixtures.ts";
import { expire, fail, fence, resolveCase, settle } from "./advance.machine.ts";
import { stopRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";
import { migrate } from "./migration.policy.ts";

const FAILURE = { at: 1, isUncertain: false, reason: "driver refusal" };
const ACCEPT = { outcome: "accepted", output: { value: "receipt" } };

function parallel(): Graph {
  const join: WorkflowNode = {
    ...WAIT,
    kind: "join",
    mode: "all",
    members: ["left", "right"],
    edges: [
      { outcome: "accepted", target: "done" },
      { outcome: "failed", target: "failure" },
      { outcome: "cancelled", target: "cancel" },
      { outcome: "replaced", target: "replacement" },
      { outcome: "resolved", target: "manual" },
    ],
  };
  const nodes = {
    work: {
      ...STEP,
      kind: "fork",
      join: "join",
      edges: [
        { outcome: "left", target: "left" },
        { outcome: "right", target: "right" },
      ],
    },
    join,
    left: worker("join"),
    right: worker("join", "peer"),
    failure: { ...STEP, kind: "abort", edges: [], reason: "failed" },
    cancel: { ...STEP, kind: "abort", edges: [], reason: "expired" },
    replacement: { ...STEP, kind: "abort", edges: [], reason: "replaced" },
    manual: { ...STEP, kind: "end", edges: [], reason: "resolved" },
  } as const;
  return running("run", planOf(nodes));
}

test("join failure revokes a waiting sibling and an old reply cannot publish", () => {
  const run = parallel();
  const [one, two] = run.effects;
  if (one === undefined || two === undefined) {
    throw new Error("missing sibling");
  }
  fail(run, fence(run, one.id), FAILURE);
  const retry = run.effects.at(-1);
  if (retry === undefined) {
    throw new Error("missing retry");
  }
  fail(run, fence(run, retry.id), FAILURE);
  expect(run.reason).toBe("failed");
  expect(two.state).toBe("revoked");
  expect(() => fence(run, two.id)).toThrow("revoked");
  expect(run.accepted).toEqual([]);
});

test("a replaced member closes the scoped join and cannot publish into its successor", () => {
  const run = parallel();
  const [one, two] = run.effects;
  if (one === undefined || two === undefined) {
    throw new Error("missing sibling");
  }
  const late = fence(run, two.id);
  fail(run, fence(run, one.id), { ...FAILURE, isReplaced: true });
  expect(run.reason).toBe("replaced");
  expect(() => settle(run, late, { at: 2, evidence: "old", result: ACCEPT })).toThrow("stale");
  expect(run.accepted).toEqual([]);
});

test("a join deadline takes the cancellation edge", () => {
  const run = parallel();
  expire(run, WAIT.deadlineMs);
  expect(run.reason).toBe("expired");
  expect(run.effects.map((effect) => effect.state)).toEqual(["revoked", "revoked"]);
});

test("an operator may substitute only a validated member; its evidence follows the resolved edge", () => {
  const run = parallel();
  const [left, right] = run.effects;
  if (left === undefined || right === undefined) {
    throw new Error("missing sibling");
  }
  fail(run, fence(run, left.id), { ...FAILURE, isUncertain: true });
  settle(run, fence(run, right.id), { at: 1, evidence: "right", result: ACCEPT });
  const actor = { kind: "host" } as const;
  expect(() =>
    resolveCase(structuredClone(run), "1:0", { actor, result: { outcome: "accepted", output: {} }, at: 2 }),
  ).toThrow("result field");
  resolveCase(run, "1:0", { actor, result: ACCEPT, at: 2 });
  expect(run.reason).toBe("resolved");
  expect(run.accepted.at(-1)?.output.left).toEqual(ACCEPT.output);
});

test("migration cannot add a read of a projection that was never frozen", () => {
  const gate = { ...WAIT, kind: "human", role: "lead", protects: [] } as const;
  const last = { ...gate, edges: [{ outcome: "accepted", target: "done" }] };
  const plan = planOf({
    work: worker("hold"),
    hold: { ...gate, edges: [{ outcome: "accepted", target: "later" }] },
    later: last,
  });
  const run = running("frozen", plan);
  const first = run.effects.at(0);
  if (first === undefined) {
    throw new Error("missing work");
  }
  settle(run, fence(run, first.id), { at: 1, result: ACCEPT, evidence: "receipt" });
  first.cleanup = "settled";
  const later = { ...last, reads: [{ node: "work", field: "$pipeFacts" }] };
  const edited = { ...plan, nodes: { ...plan.nodes, later } };
  expect(() => migrate(run, edited, { at: 2, digest: run.digest })).toThrow("projection");
  expect(run.migrations).toBeEmpty();
});

test("plan migration requires a frozen boundary, compatible old evidence and the expected digest", () => {
  const run = running("migrate");
  const { plan } = run;
  expect(() => migrate(run, plan, { at: 1, digest: run.digest })).toThrow("quiescent");
  stopRun(run, { status: "cancelled" });
  expect(() => migrate(run, plan, { at: 1, digest: run.digest })).toThrow("quiescent");
  const paused = running(
    "wait",
    planOf({
      work: {
        ...WAIT,
        kind: "human",
        role: "lead",
        protects: [],
        edges: [{ outcome: "accepted", target: "done" }],
      },
    }),
  );
  const { digest: before } = paused;
  expect(() => migrate(paused, plan, { at: 1, digest: before })).toThrow("frozen");
  const filtered = { ...paused.plan, translator: { facts: ["usage"] } };
  expect(() => migrate(paused, filtered, { at: 1, digest: before })).toThrow("translator");
  migrate(paused, { ...paused.plan, name: "edited" }, { at: 1, digest: before });
  expect(paused.migrations[0]?.from).toBe(before);
  expect(() => migrate(paused, plan, { at: 1, digest: before })).toThrow("quiescent");
});
