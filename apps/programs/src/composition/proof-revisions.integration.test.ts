import { expect, test } from "bun:test";
import { type CheckObjective, compileReactions } from "@seatd/program/reactions";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { replay } from "../run/reactions.policy.ts";
import type { Input } from "../run/reactions.types.ts";
import { admission, binding, objective, rules, run } from "./_inspection.ts";

type Journal = ReactionStore;
const version = 13;
const changed = 14;
const ports = ["branch", "permission", "rating"];
const goal: CheckObjective = {
  ...objective,
  requires: ports.map((id) => ({ id, producer: id, generation: 1, after: [] })),
  duties: [
    { id: "review", action: "review", after: [] },
    { id: "publish", action: "publish", after: ["review"] },
  ],
};
const plan = compileReactions("release", rules, { objective: goal });
const changes = [
  { id: "branch", version: changed, isPositive: true, reason: "superseded" },
  { id: "permission", version, isPositive: false, reason: "withdrawn" },
  { id: "rating", version, isPositive: true, reason: "corrected" },
] as const;
function original(id: string): Observation {
  return {
    id,
    producer: id,
    generation: 1,
    version,
    subject: "sample",
    reference: "first",
    isPositive: true,
    sequence: 1,
  };
}
function replace({ id, version: next, isPositive }: (typeof changes)[number]): Observation {
  return { ...original(id), version: next, isPositive, reference: "replacement", sequence: 2 };
}
function observe(journal: Journal, fact: Observation): void {
  journal.capture(run, { at: 2, input: { kind: "observe", fact } });
}
function step(journal: Journal, input: Input): void {
  journal.commit(run, journal.read(run).revision, { input, at: 2 });
}
function accept(journal: Journal): void {
  const { request } = journal.read(run).cut;
  if (!request) {
    throw new Error("No dispatched check");
  }
  step(journal, {
    kind: "receipt",
    receipt: { request, application: request.operation, outcome: "check.passed" },
  });
}
function begin(db: WorkflowStore): Journal {
  const j = new ReactionStore(db);
  const admitted = verifiedPlan(plan);
  j.admit({ ...admission, version, plan: admitted, objective: admitted.objective }, 1);
  for (const id of ports) {
    observe(j, original(id));
  }
  for (const _id of ports) {
    step(j, { kind: "reduce" });
  }
  step(j, { kind: "reduce" });
  step(j, { kind: "dispatch", binding });
  accept(j);
  return j;
}
function finish(j: Journal): void {
  for (const _duty of goal.duties ?? []) {
    step(j, { kind: "reduce" });
    step(j, { kind: "dispatch", binding });
    accept(j);
  }
  step(j, { kind: "reduce" });
}
for (const change of changes) {
  for (const timing of ["before finish", "during grading"]) {
    test(`${change.reason} input ${timing} fences the old writer before reduction and survives recovery`, () => {
      using dir = replayDirectory();
      const path = `${dir.path}/history.sqlite`;
      const replacement = replace(change);
      {
        using db = new WorkflowStore(path);
        const j = begin(db);
        if (timing === "during grading") {
          step(j, { kind: "reduce" });
          step(j, { kind: "dispatch", binding });
        }
        const prior = j.read(run);
        expect(prior.cut.finish !== undefined).toBe(timing === "during grading");
        using other = new WorkflowStore(path);
        observe(new ReactionStore(other), replacement);
        expect(j.commit(run, prior.revision, { at: 3, input: { kind: "reduce" } })).toBeUndefined();
        expect(j.read(run).cut).toMatchObject({
          remaining: prior.cut.remaining,
          deadline: prior.cut.deadline,
          request: prior.cut.request,
        });
      }
      using db = new WorkflowStore(path);
      const j = new ReactionStore(db);
      const history = j.history(run);
      observe(j, replacement);
      observe(j, original(change.id));
      expect(j.history(run)).toEqual(history);
      expect(replay(history)).toMatchObject({ disposition: "invalidated", invalidated: change.reason });
      expect(j.cursors(run)).toMatchObject({
        proofRevision: { ordinal: 1, state: "invalidated", previous: original(change.id) },
      });
      expect(j.unfinished()).toEqual([]);
    });
  }
  test(`a late ${change.reason} opens one proof revision without replaying work`, () => {
    using dir = replayDirectory();
    const path = `${dir.path}/late.sqlite`;
    const fact = replace(change);
    {
      using db = new WorkflowStore(path);
      const j = begin(db);
      finish(j);
      const originalHistory = j.history(run);
      observe(j, fact);
      expect(j.history(run)).toEqual(originalHistory);
      expect(j.cursors(run)).toMatchObject({
        proofRevision: {
          state: "open",
          ordinal: 1,
          base: originalHistory.entries.length,
          input: { reason: change.reason, fact },
        },
      });
    }
    using db = new WorkflowStore(path);
    const j = new ReactionStore(db);
    observe(j, fact);
    expect(replay(j.history(run)).disposition).toBe("success");
    expect(j.cursors(run).proofRevision?.ordinal).toBe(1);
    expect(j.unfinished()).toEqual([]);
  });
}

test("only contiguous positions on the original stream may revise a proof", () => {
  using db = new WorkflowStore(":memory:");
  const j = begin(db);
  finish(j);
  const next = replace(changes[0]);
  for (const patch of [
    { subject: "other" },
    { generation: 2 },
    { producer: "different" },
    { sequence: 3 },
    { sequence: 1 },
    { version: 1 },
    { result: { status: "failure" as const } },
  ]) {
    expect(() => observe(j, { ...next, ...patch })).toThrow();
  }
  expect(j.cursors(run).proofRevision).toBeUndefined();
  observe(j, next);
  const later = { ...next, sequence: 3, reference: "later" };
  observe(j, later);
  observe(j, next);
  expect(() => observe(j, { ...next, reference: "collision" })).toThrow("Conflicting");
  expect(() => observe(j, { ...next, sequence: 4, version })).toThrow();
  expect(j.cursors(run).proofRevision).toMatchObject({ ordinal: 2, previous: next, input: { fact: later } });
  expect(j.cursors(run).sources.find((s) => s.producer === next.producer)?.received).toBe(later.sequence);
});

test("explicit invalidations are idempotent and cannot overwrite a terminal cut", () => {
  using db = new WorkflowStore(":memory:");
  const j = begin(db);
  const withdrawal = { at: 2, input: { kind: "invalidate", reason: "withdrawn", version } } as const;
  j.capture(run, withdrawal);
  const history = j.history(run);
  j.capture(run, withdrawal);
  expect(j.cursors(run).proofRevision?.ordinal).toBe(1);
  const update = { at: 3, input: { kind: "invalidate", reason: "superseded", version: changed } } as const;
  j.capture(run, update);
  j.capture(run, update);
  expect(j.history(run)).toEqual(history);
  expect(j.cursors(run).proofRevision).toMatchObject({ ordinal: 2, state: "open" });
  expect(replay(history).invalidated).toBe("withdrawn");
});

test("a correction between grading and retirement defeats the pending success", () => {
  using db = new WorkflowStore(":memory:");
  const j = new ReactionStore(db);
  const managed = compileReactions("release", rules, {
    objective: {
      ...objective,
      requires: ports.slice(0, 1).map((id) => ({ id, producer: id, generation: 1, after: [] })),
      endpoint: {
        template: { id: "reviewer", adapter: "test", argv: ["reviewer"], cwd: "/tmp", workspace: "isolated" },
        catalog: { adapter: "test", revision: "v1" },
        actions: ["inspect"],
        cleanupMs: 1,
      },
    },
  });
  j.admit(
    { ...admission, principal: "host", version, plan: verifiedPlan(managed), objective: managed.objective },
    1,
  );
  observe(j, original("branch"));
  step(j, { kind: "reduce" });
  step(j, { kind: "reduce" });
  step(j, { kind: "dispatch", binding });
  accept(j);
  step(j, { kind: "reduce" });
  const prior = j.read(run);
  expect(prior.cut.pendingDisposition).toBe("success");
  const first = replace(changes[0]);
  const second = { ...first, sequence: 3, reference: "further revision" };
  observe(j, first);
  observe(j, second);
  observe(j, first);
  expect(j.cursors(run).proofRevision).toMatchObject({
    ordinal: 2,
    state: "invalidated",
    previous: first,
    input: { fact: second },
  });
  const cleanup = { kind: "settleCleanup", result: "proven" } as const;
  expect(j.commit(run, prior.revision, { at: 3, input: cleanup })).toBeUndefined();
  step(j, cleanup);
  expect(replay(j.history(run))).toMatchObject({
    cleanup: "proven",
    disposition: "invalidated",
    frontier: { revised: [second] },
  });
});

test("a publication result after invalidation is retained only against its own dispatch", () => {
  using dir = replayDirectory();
  const path = `${dir.path}/late-publication.sqlite`;
  const [, change] = changes;
  {
    using store = new WorkflowStore(path);
    const journal = begin(store);
    step(journal, { kind: "reduce" });
    step(journal, { kind: "dispatch", binding });
    accept(journal);
    step(journal, { kind: "reduce" });
    step(journal, { kind: "dispatch", binding });
    const {
      revision: dispatch,
      cut: { request },
    } = journal.read(run);
    if (request?.action !== "publish") {
      throw new Error("Publication was not sent");
    }
    observe(journal, replace(change));
    const closed = journal.read(run);
    const receipt = { request, application: "external-publication", outcome: "check.passed" };
    expect(() => step(journal, { kind: "lateReceipt", dispatch: dispatch - 1, receipt })).toThrow(
      "matching dispatch",
    );
    step(journal, { kind: "receipt", receipt });
    step(journal, { kind: "receipt", receipt });
    expect(journal.read(run)).toEqual({ revision: closed.revision + 1, cut: closed.cut });
    expect(journal.history(run).entries.at(-1)?.input).toEqual({ kind: "lateReceipt", dispatch, receipt });
    expect(() => step(journal, { kind: "receipt", receipt: { ...receipt, application: "other" } })).toThrow(
      "Conflicting",
    );
  }
  using reopened = new WorkflowStore(path);
  expect(replay(new ReactionStore(reopened).history(run))).toMatchObject({
    disposition: "invalidated",
    invalidated: "withdrawn",
  });
});
