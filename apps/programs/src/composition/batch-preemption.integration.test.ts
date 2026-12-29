import { expect, test } from "bun:test";
import { type Batch, compileReactions, verifyBatch } from "@seatd/program/reactions";
import { storeDirectory } from "../adapters/sqlite/_tap.ts";
import { verifiedPlan } from "../adapters/sqlite/_verified-plan.ts";
import { type BatchRecord, summary } from "../adapters/sqlite/batch-summary.sqlite.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { binding, objective, rules } from "./_inspection.ts";
import { decideBatchSlotFinish } from "./batch-grade.ts";
import { assertDisplacedCleanup, hasDescendantCleanupFailure } from "./descendant-retirement.ts";

const THREE_SLOTS = 3;
const id = "preemption-tests";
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

test("stale active completion cannot overwrite a preempted early-stop sibling", () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const store = new Batches(db);
  store.admit(id, plan, batch(THREE_SLOTS, { stopAfterSuccesses: 1, shouldPreemptOnStop: true }));
  store.claim();
  const winner = head(store, 0);
  const loser = head(store, 1);
  store.finish(winner, { disposition: "success", isQuarantined: false });
  expect(current(store).slots.at(1)).toMatchObject({ state: "withdrawing", disposition: "early-stop" });

  // Stale active finisher attempts to write success/failure on the preempted slot.
  store.finish(loser, { disposition: "success", isQuarantined: false });
  expect(current(store).slots.at(1)).toMatchObject({ state: "withdrawing", disposition: "early-stop" });
  store.finish(loser, { disposition: "failure", isQuarantined: false });
  expect(current(store).slots.at(1)).toMatchObject({ state: "withdrawing", disposition: "early-stop" });

  // Only early-stop (or uncertain quarantine) completes a preempted slot.
  store.finish(loser, { disposition: "early-stop", isQuarantined: false });
  expect(current(store).slots.at(1)).toMatchObject({ state: "cancelled", disposition: "early-stop" });
  expect(summary(current(store))).toMatchObject({
    status: "stopped",
    counts: { expected: 3, graded: 1, success: 1, skipped: 2, loss: 0 },
  });
});

test("shouldPreemptOnStop does not early-stop queued slots when a sibling is withdrawing from dispute or manual cancel", () => {
  using dir = storeDirectory();
  for (const mode of ["dispute", "withdraw"] as const) {
    using db = new WorkflowStore(`${dir.path}/${mode}.sqlite`);
    const store = new Batches(db);
    store.admit(id, plan, batch(THREE_SLOTS, { stopAfterSuccesses: 1, shouldPreemptOnStop: true }));
    store.claim();
    if (mode === "dispute") {
      store.dispute(head(store, 1));
    } else {
      store.cancel(id, "1");
    }
    store.finish(head(store, 0), { disposition: "success", isQuarantined: false });
    expect(current(store).slots.at(2)?.state).toBe("queued");
  }
});

function linkQuarantinedNestedBatch(db: WorkflowStore, store: Batches, parentRun: string): string {
  const nestedBatchId = "nested-child-batch";
  store.admit(nestedBatchId, plan, batch(1, {}));
  store.claim();
  const [nestedSlot] = store.read(nestedBatchId)?.slots ?? [];
  if (!nestedSlot) {
    throw new Error("Missing nested slot");
  }
  store.finish(nestedSlot.run, { disposition: "uncertain", isQuarantined: true });
  const pin = JSON.stringify({
    id: parentRun,
    port: "nested",
    child: nestedBatchId,
    trigger: "t1",
    digest: "digest-1",
    plan,
    deadline: 9_999_999_999_999,
    depth: 1,
    actions: 1,
  });
  db.db.run("INSERT INTO extension_links(id,port,child,pin,owner,epoch,state) VALUES(?,?,?,?,?,?,?)", [
    parentRun,
    "nested",
    nestedBatchId,
    pin,
    "host",
    1,
    "cancelled",
  ]);
  return nestedBatchId;
}

test("decideBatchSlotFinish quarantines a slot when a descendant child fails retirement", () => {
  using dir = storeDirectory();
  using db = new WorkflowStore(`${dir.path}/workflows.sqlite`);
  const store = new Batches(db);
  const leases = new Endpoints(db);
  const links = new Links(db);
  const journal = new ReactionStore(db);
  store.admit(id, plan, batch(1, {}));
  store.claim();
  const slotRun = head(store, 0);
  const slotRow = { run: slotRun, key: slotRun, plan, subject: "page", started: 1 };
  const live = { binding, source: "stream", child: 1, attempt: 1, episode: "seat_1", seat: "worker" };
  leases.bind(slotRow, live, journal);
  leases.save({ ...slotRow, live, settled: true, isRetired: true });
  const nestedBatchId = linkQuarantinedNestedBatch(db, store, slotRun);

  expect(hasDescendantCleanupFailure(links, leases, store, slotRun)).toBe(true);
  expect(() => assertDisplacedCleanup(links, leases, store, nestedBatchId)).toThrow(
    "Displaced attachment cleanup failed",
  );
  const [slot] = current(store).slots;
  if (!slot) {
    throw new Error("Missing slot");
  }
  expect(
    decideBatchSlotFinish({ journal, leases, links, queue: store }, current(store), slot, "withdrawing"),
  ).toEqual({ kind: "finish", disposition: "uncertain", isQuarantined: true });
});
