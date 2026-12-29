import { expect, test } from "bun:test";
import type { Batch } from "@seatd/program/reactions";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { run, workerPlan } from "./_inspection.ts";
import { closedWorker, settlementContext } from "./_settled-worker.ts";
import { decideBatchSlotFinish } from "./batch-grade.ts";
import { BatchRunner } from "./batch-runner.ts";
import { runCoordinator } from "./run-coordinator.ts";
import { settleRun } from "./run-settlement.ts";

const id = "pages";
const plan = workerPlan("isolated");
const reason = "release refused";

function twoSlots(completion?: Batch["completion"]): Batch {
  return {
    version: 1,
    slots: [
      { id: "0", subject: "first page" },
      { id: "1", subject: "second page" },
    ],
    capacity: 1,
    maxActions: 1,
    ...(completion && { completion }),
  };
}

/** Admits the batch, starts its first slot and ends it with success while its worker was never confirmed stopped. */
function firstSlotHeld(db: WorkflowStore, batch: Batch): string {
  const queue = new Batches(db);
  queue.admit(id, plan, batch);
  queue.claim();
  const first = queue.read(id)?.slots.at(0)?.run;
  if (first === undefined) {
    throw new Error("Missing first slot");
  }
  new Endpoints(db).save({
    run: first,
    key: "first",
    plan,
    subject: "first page",
    started: 1,
    settled: true,
    isRetired: false,
    cleanupFault: { reason, at: 1, held: [{ tool: "worker", seat: "worker", episode: "seat_1" }] },
  });
  queue.finish(first, { disposition: "success", isQuarantined: false });
  return first;
}

function coordinator(
  db: WorkflowStore,
  root: string,
  signal: AbortSignal,
): ReturnType<typeof runCoordinator> {
  return runCoordinator(db, root, {
    signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  });
}

test("a slot whose run kept its result beside a failed cleanup takes that result; a broken run is still held back", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    release: () => ({ ok: false, error: "BACKEND_DENIED", reason }),
  });
  using db = new WorkflowStore(":memory:");
  const ctx = settlementContext(db, dir.path);
  await settleRun(ctx, closedWorker(ctx, dir.path), Date.now());
  const queue = new Batches(db);
  const group = queue.admit(id, plan, twoSlots());
  const decide = (): unknown =>
    decideBatchSlotFinish(
      { journal: ctx.journal, leases: ctx.rows, links: new Links(db), queue },
      group,
      { id: "0", subject: "record", run, state: "active" },
      "active",
    );
  expect(decide()).toEqual({ kind: "finish", disposition: "success", isQuarantined: false });
  const kept = ctx.rows.read(run);
  if (!kept) {
    throw new Error("Missing run");
  }
  ctx.rows.save({ ...kept, fault: "the run broke" });
  expect(decide()).toEqual({ kind: "finish", disposition: "uncertain", isQuarantined: true });
});

test("a finished slot whose tools are still held keeps its place until they are given back", () => {
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, twoSlots());
  const queue = new Batches(db);
  queue.claim([first]);
  expect(queue.read(id)?.slots.at(1)?.state).toBe("queued");
  expect(queue.places(id, [first])).toEqual([{ batch: id, slot: "0", run: first, state: "settled" }]);
  queue.claim([]);
  expect(queue.read(id)?.slots.at(1)?.state).toBe("active");
  expect(queue.places(id, [])).toMatchObject([{ slot: "1", state: "active" }]);
});

test("a batch that cannot start its next slot says which slot holds the place and why, and take frees it", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    launch: () => ({ ok: false, error: "BACKEND_DENIED", reason: "no launch in this test" }),
  });
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, twoSlots());
  const stop = new AbortController();
  const groups = new BatchRunner(db, coordinator(db, dir.path, stop.signal), stop.signal);
  const place = { batch: id, slot: "0", run: first, reason, tools: [{ tool: "worker", seat: "worker" }] };
  expect(await groups.submit({ action: "recover", id })).toMatchObject({ held: [place], waitingOn: [place] });
  const queue = new Batches(db);
  expect(queue.read(id)?.slots.at(1)?.state).toBe("queued");

  const answer = await groups.submit({ action: "take", id, onHeld: "take" });
  expect(new Endpoints(db).read(first)).toMatchObject({
    isRetired: true,
    cleanupFault: { recoveredAt: expect.any(Number) },
  });
  expect(queue.read(id)?.slots.at(0)).toMatchObject({ state: "settled", disposition: "success" });
  expect(queue.read(id)?.slots.at(1)?.state).not.toBe("queued");
  expect(answer).not.toHaveProperty("waitingOn");
  expect(answer).not.toHaveProperty("held");
  stop.abort();
});

test("a batch that reached its target finishes though a failed cleanup still holds a place", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, twoSlots({ stopAfterSuccesses: 1 }));
  const stop = new AbortController();
  const groups = new BatchRunner(db, coordinator(db, dir.path, stop.signal), stop.signal);
  const answer = await groups.submit({ action: "recover", id });
  expect(answer).toMatchObject({
    status: "stopped",
    counts: { success: 1, skipped: 1, unresolved: 0 },
    held: [{ slot: "0", run: first, reason }],
  });
  expect(answer).not.toHaveProperty("waitingOn");
  stop.abort();
});
