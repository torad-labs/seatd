import { expect, test } from "bun:test";
import { selects } from "./selection.policy.ts";
import { verifyPlan } from "./verify.policy.ts";
import { all, flow, human, observe, pipeFacts, workflow } from "./workflow.ts";

const receipt = { directory: "/private/pipe", source: "source", deadline: "5m" } as const;
const progress = observe("seen", { ...receipt, fact: "progress", after: 3 });
const translator = { facts: ["testResult"], interfaces: ["progress@1"] };

test("observation spends no sessions or Fleet slots, even with two readers on one source", () => {
  const second = observe("other", { ...receipt, fact: "testResult" });
  const review = human("review", {
    role: "lead",
    protects: [progress.output.payload, pipeFacts(second)],
    deadline: "1h",
  });
  const plan = workflow("two", flow(all(progress, second), review), { translator });
  expect(verifyPlan(plan)).toMatchObject({ ok: true, demand: { sessions: 0, slots: 0, escalations: 1 } });
  expect(plan.sessions).toEqual({});
  expect(plan.nodes.seen).toMatchObject({ kind: "observe", after: 3, source: "source" });
});

test("a selector cannot suppress mandatory facts or make an awaited fact unreachable", () => {
  const plan = workflow("watch", progress, { translator });
  expect(verifyPlan(plan).ok).toBe(true);
  for (const name of ["turnEnded", "processExited", "promptOpened", "promptSettled", "failure"]) {
    expect(selects({}, name)).toBe(true);
  }
  expect(selects(translator, "usage")).toBe(false);
  for (const invalid of [
    {},
    { facts: ["progress", "progress"] },
    { facts: ["progress", " "] },
    { interfaces: ["progress@2"] },
    { facts: "progress" },
    { facts: ["progress"], actions: ["input"] },
  ]) {
    expect(verifyPlan({ ...plan, translator: invalid }).ok).toBe(false);
  }
});

test("a worker result cannot impersonate the journal projection", () => {
  const plan = workflow("watch", progress);
  const forged = {
    ...plan.nodes.seen,
    kind: "human",
    role: "lead",
    protects: [],
    result: { $pipeFacts: "array" },
  };
  expect(verifyPlan({ ...plan, nodes: { ...plan.nodes, seen: forged } }).ok).toBe(false);
});

test("observers need a pinned source, canonical directory, deadline and immutable output shape", () => {
  const plan = workflow("watch", progress);
  for (const invalid of [
    { source: "" },
    { after: -1 },
    { directory: "../elsewhere" },
    { directory: "/a/../b" },
    { session: "writer" },
    { actions: ["input"] },
    { deadlineMs: 0 },
    { result: { ok: "boolean" } },
  ]) {
    const nodes = { ...plan.nodes, seen: { ...plan.nodes.seen, ...invalid } };
    expect(verifyPlan({ ...plan, nodes }).ok).toBe(false);
  }
});
