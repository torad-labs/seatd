import { expect, test } from "bun:test";
import { type Batch, compileReactions, verifyBatch } from "@seatd/program/reactions";
import { storeDirectory } from "../adapters/sqlite/_tap.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { type BatchRecord, summary } from "../adapters/sqlite/batch-summary.sqlite.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { binding, objective, rules } from "./_inspection.ts";
import { BatchRunner } from "./batch-runner.ts";
import { runCoordinator } from "./run-coordinator.ts";

const THREE_SLOTS = 3;
const RECEIVED = 3;
const REDUCED = 4;
const id = "documents";
const draft = compileReactions("inspection", rules, {
  objective: {
    ...objective,
    endpoint: {
      template: { id: "worker", adapter: "test", argv: ["worker"], cwd: "/tmp", workspace: "isolated" },
      catalog: { adapter: "test", revision: "v1" },
      actions: ["inspect"],
      cleanupMs: 5000,
    },
  },
});

const plan = verifiedPlan(draft);

function batch(size: number, completion: NonNullable<Batch["completion"]>): Batch {
  const slots = Array.from({ length: size }, (_, index) => ({ id: String(index), subject: "page" }));
  return verifyBatch(plan, {
    version: 1,
    slots,
    capacity: 2,
    maxActions: size + (completion.maxReplacements ?? 0),
    completion,
  });
}

function current(store: Batches): BatchRecord {
  const group = store.read(id);
  if (!group) {
    throw new Error("Missing batch");
  }
  return group;
}

function head(store: Batches, index: number): string {
  const slot = current(store).slots.at(index);
  if (!slot) {
    throw new Error("Missing slot");
  }
  return slot.run;
}

const win = { disposition: "success", isQuarantined: false };
const loss = { disposition: "failure", isQuarantined: false };
const unissued = { disposition: "expired", isQuarantined: false, isUnissued: true };

test("optional admission reserves replacements and distinguishes empty from incomplete", () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const store = new Batches(db);
  const empty = batch(0, {});
  expect(summary(store.admit(id, plan, empty))).toMatchObject({ status: "empty", counts: { physical: 0 } });
  expect(store.claim()).toEqual([]);
  const work = batch(2, { maxReplacements: 1 });
  expect(() => verifyBatch(plan, { ...work, maxActions: 2 })).toThrow("3 actions");
  for (const completion of [
    { maxReplacements: -1 },
    { stopAfterSuccesses: 0 },
    { minimumSuccesses: 0.5 },
    { shouldPreemptOnStop: true },
  ]) {
    expect(() => verifyBatch(plan, { ...work, completion })).toThrow();
  }
  const duplicate = { id: "a", subject: "page" };
  expect(() => verifyBatch(plan, { ...work, slots: [duplicate, duplicate] })).toThrow("Duplicate");
});

test("twelve logical heads survive replacement, replay, duplicate completion and a late original", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  const size = 12;
  const work = {
    ...batch(size, { maxReplacements: 1 }),
    service: { id: "reader", revision: "v1", capacity: 2, queue: size },
  };
  let original: string;
  {
    using db = new WorkflowStore(path);
    const store = new Batches(db);
    store.admit(id, plan, work);
    store.claim();
    original = head(store, 0);
    store.finish(original, unissued);
    store.finish(original, unissued);
  }
  using db = new WorkflowStore(path);
  const store = new Batches(db);
  const restored = store.admit(id, plan, work);
  const run = head(store, 0);
  expect(run).not.toBe(original);
  expect(restored.slots.at(0)).toMatchObject({ run, supersedes: original, ticket: { id: run } });
  expect(restored.replacements).toEqual([{ slot: "0", run, supersedes: original }]);
  store.finish(original, win);
  for (let index = 1; index < size; index += 1) {
    const next = head(store, index);
    store.finish(next, loss);
    store.finish(next, win);
    store.claim();
  }
  expect(summary(current(store))).toMatchObject({
    status: "interrupted",
    counts: { physical: size + 1, graded: size - 1, unresolved: 1 },
  });
  store.finish(run, win);
  store.finish(original, unissued);
  expect(summary(current(store))).toMatchObject({
    status: "complete",
    counts: { expected: size, physical: size + 1, graded: size, loss: size - 1, success: 1 },
  });
  expect(
    store
      .events(id)
      .filter((entry) => entry.run === original)
      .at(-1)?.disposition,
  ).toBe("expired");
});

test("a replacement exhausts a shared finite budget; cancellation and abandonment are not skips", () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const store = new Batches(db);
  store.admit(id, plan, batch(THREE_SLOTS, { maxReplacements: 1, stopAfterSuccesses: 1 }));
  store.claim();
  store.finish(head(store, 0), unissued);
  store.finish(head(store, 1), { disposition: "uncertain", isQuarantined: true });
  store.finish(head(store, 1), win);
  expect(current(store).slots.at(1)?.state).toBe("quarantined");
  store.cancel(id, "2");
  store.claim();
  store.finish(head(store, 0), unissued);
  store.finish(head(store, 1), { disposition: "uncertain", isQuarantined: false });
  expect(summary(current(store))).toMatchObject({
    status: "interrupted",
    counts: { replacements: 1, graded: 0, invalid: 1, unresolved: 2, skipped: 0 },
  });
});

test("stop drains a concurrently active sibling before sealing the untouched suffix", () => {
  using dir = storeDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  {
    using db = new WorkflowStore(path);
    const store = new Batches(db);
    store.admit(id, plan, batch(THREE_SLOTS, { stopAfterSuccesses: 1 }));
    store.claim();
    store.finish(head(store, 0), win);
    store.claim();
    expect(current(store).slots.at(2)?.state).toBe("queued");
    expect(summary(current(store)).counts.skipped).toBe(0);
    store.finish(head(store, 1), loss);
  }
  using db = new WorkflowStore(path);
  const store = new Batches(db);
  expect(store.claim()).toEqual([]);
  expect(summary(current(store))).toMatchObject({
    status: "stopped",
    counts: { expected: 3, physical: 2, skipped: 1, graded: 2, success: 1, loss: 1 },
  });
  expect(current(store).slots.at(2)?.disposition).toBe("early-stop");
});

test("shouldPreemptOnStop immediately transitions active siblings to withdrawing early-stop", () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const store = new Batches(db);
  store.admit(id, plan, batch(THREE_SLOTS, { stopAfterSuccesses: 1, shouldPreemptOnStop: true }));
  store.claim();
  store.finish(head(store, 0), win);
  expect(current(store).slots.at(1)?.state).toBe("withdrawing");
  expect(current(store).slots.at(1)?.disposition).toBe("early-stop");
  expect(current(store).slots.at(2)?.state).toBe("cancelled");
  expect(current(store).slots.at(2)?.disposition).toBe("early-stop");
  store.finish(head(store, 1), { disposition: "early-stop", isQuarantined: false });
  expect(summary(current(store))).toMatchObject({
    status: "stopped",
    counts: { expected: 3, physical: 1, skipped: 2, graded: 1, success: 1, loss: 0 },
  });
});

function settled(db: WorkflowStore, run: string, outcome: string, result: "proven" | "failed"): void {
  const rows = new Endpoints(db);
  const journal = reactions(db);
  const row = { run, key: run, plan, subject: "page", started: 1 };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  rows.bind(row, live, journal);
  const request = journal.commit(run, 0, { at: 1, input: { kind: "reduce" } })?.request;
  if (!request) {
    throw new Error("Missing committed request");
  }
  journal.commit(run, 1, { at: 1, input: { kind: "dispatch", binding } });
  const receipt = { request, application: run, outcome };
  journal.commit(run, 2, { at: 1, input: { kind: "receipt", receipt } });
  journal.commit(run, RECEIVED, { at: 1, input: { kind: "reduce" } });
  journal.commit(run, REDUCED, { at: 1, input: { kind: "settleCleanup", result } });
  rows.save({ ...row, live, settled: true });
}

async function recover(db: WorkflowStore, root: string): Promise<unknown> {
  const { signal } = new AbortController();
  const managed = runCoordinator(db, root, {
    signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  });
  return await new BatchRunner(db, managed, signal).submit({ action: "recover", id });
}

test("recovery counts verified losses without retry; failed cleanup cannot fabricate a negative", async () => {
  using dir = storeDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  {
    using db = new WorkflowStore(path);
    const store = new Batches(db);
    store.admit(id, plan, batch(2, { maxReplacements: 1, minimumSuccesses: 1 }));
    store.claim();
    settled(db, head(store, 0), "check.failed", "proven");
    settled(db, head(store, 1), "check.passed", "failed");
  }
  using db = new WorkflowStore(path);
  expect(await recover(db, dir.path)).toMatchObject({
    status: "interrupted",
    counts: { physical: 2, graded: 1, loss: 1, unresolved: 1, replacements: 0 },
  });
});

test("a retired pre-dispatch expiry without credit is invalid, not a loss or a skip", async () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const store = new Batches(db);
  store.admit(id, plan, batch(1, {}));
  store.claim();
  const run = head(store, 0);
  new Endpoints(db).save({ run, key: run, plan, subject: "page", started: 1, settled: true });
  expect(await recover(db, dir.path)).toMatchObject({
    status: "invalid",
    counts: { graded: 0, skipped: 0, invalid: 1, physical: 1 },
  });
});

test("flat correct and flat wrong preserve the denominator independently of a promised minimum", async () => {
  using dir = storeDirectory();
  for (const [outcome, status, success, lost] of [
    ["check.failed", "insufficient", 0, 2],
    ["check.passed", "complete", 2, 0],
  ] as const) {
    using db = new WorkflowStore(`${dir.path}/${outcome}.sqlite`);
    const store = new Batches(db);
    store.admit(id, plan, batch(2, { maxReplacements: 1, minimumSuccesses: 1 }));
    store.claim();
    settled(db, head(store, 0), outcome, "proven");
    settled(db, head(store, 1), outcome, "proven");
    expect(await recover(db, dir.path)).toMatchObject({
      status,
      counts: { graded: 2, success, loss: lost, replacements: 0 },
    });
  }
});
