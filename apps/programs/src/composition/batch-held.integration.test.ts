import { expect, test } from "bun:test";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { firstSlotHeld, id, pages, plan, reason, runnerIn, runOf } from "./_held-batch.ts";
import { run } from "./_inspection.ts";
import { closedWorker, settlementContext } from "./_settled-worker.ts";
import { decideBatchSlotFinish } from "./batch-grade.ts";
import { settleRun } from "./run-settlement.ts";

const noLaunch = {
  launch: (): JsonValue => ({ ok: false, error: "BACKEND_DENIED", reason: "no launch in this test" }),
};

test("a slot whose run kept its result beside a failed cleanup takes that result; a broken run is still held back", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    release: () => ({ ok: false, error: "BACKEND_DENIED", reason }),
  });
  using db = new WorkflowStore(":memory:");
  const ctx = settlementContext(db, dir.path);
  await settleRun(ctx, closedWorker(ctx, dir.path), Date.now());
  const queue = new Batches(db);
  const group = queue.admit(id, plan, pages(2));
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

test("a batch that cannot start its next slot says which slot holds the place and why, and take frees it", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), noLaunch);
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2));
  const { groups, stop } = runnerIn(db, dir.path);
  const place = {
    batch: id,
    slot: "0",
    run: first,
    reason,
    tools: [{ tool: "worker", seat: "worker", episode: "seat_1" }],
  };
  const stuck = await groups.submit({ action: "recover", id, onHeld: "ask" });
  expect(stuck).toHaveProperty("held", [place]);
  expect(stuck).toHaveProperty("waitingOn", [place]);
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

test("a slot that ended uncertain holds its place until someone answers, so the batch says so at once", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), noLaunch);
  using db = new WorkflowStore(":memory:");
  const queue = new Batches(db);
  queue.admit(id, plan, pages(2));
  queue.claim();
  const first = runOf(db, 0);
  const ended = { run: first, key: "first", plan, subject: "page 0", started: 1 };
  new Endpoints(db).save({ ...ended, settled: true, isRetired: true });
  queue.finish(first, { disposition: "uncertain", isQuarantined: true });
  const { groups, stop } = runnerIn(db, dir.path);
  const uncertain = {
    batch: id,
    slot: "0",
    run: first,
    reason: "its result is uncertain",
    tools: [],
    isAnswerNeeded: true,
  };
  // A request from inside waits for what comes free by itself. Nothing here does, so it is answered.
  expect(await groups.submit({ action: "recover", id })).toHaveProperty("waitingOn", [uncertain]);
  expect(queue.read(id)?.slots.at(1)?.state).toBe("queued");

  const answer = await groups.submit({ action: "take", id, onHeld: "take" });
  expect(queue.read(id)?.slots.at(0)).toMatchObject({ state: "settled", disposition: "uncertain" });
  expect(queue.read(id)?.slots.at(1)?.state).not.toBe("queued");
  expect(answer).not.toHaveProperty("waitingOn");
  stop.abort();
});

test("a batch that reached its target finishes though a failed cleanup still holds a place", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using db = new WorkflowStore(":memory:");
  const first = firstSlotHeld(db, pages(2, { completion: { stopAfterSuccesses: 1 } }));
  const { groups, stop } = runnerIn(db, dir.path);
  const answer = await groups.submit({ action: "recover", id });
  expect(answer).toMatchObject({
    status: "stopped",
    counts: { success: 1, skipped: 1, unresolved: 0 },
    held: [{ slot: "0", run: first, reason }],
  });
  expect(answer).not.toHaveProperty("waitingOn");
  stop.abort();
});
