import { expect, test } from "bun:test";
import type { Batch } from "@seatd/program/reactions";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { MANAGED_CAPABILITY } from "@seatd/protocol/managed-pipes";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "../run/_daemon-stand-in.ts";
import { workerPlan } from "./_inspection.ts";
import { BatchRunner } from "./batch-runner.ts";
import type { Command } from "./program-router.ts";
import { runCoordinator } from "./run-coordinator.ts";

const id = "documents";
const slotId = "first";
const subject = "page";
const plan = workerPlan("shared");
const batch: Batch = {
  version: 1,
  slots: [{ id: slotId, subject }],
  capacity: 1,
  maxActions: 1,
  service: { id: "index", revision: "r1", capacity: 1, queue: 1 },
};

function activate(db: WorkflowStore): string {
  const store = new Batches(db);
  const slot = store.admit(id, plan, batch).slots.at(0);
  if (!slot?.ticket) {
    throw new Error("Missing service ticket");
  }
  store.claim();
  const { run, ticket } = slot;
  new Endpoints(db).save({ run, ticket, key: "key", plan, subject, started: Date.now() });
  return run;
}

function controller(db: WorkflowStore, root: string): ReturnType<typeof runCoordinator> {
  return runCoordinator(db, root, {
    signal: new AbortController().signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  });
}

async function submit(groups: BatchRunner, command: Command): Promise<unknown> {
  return await groups.submit(command);
}

test("a failed retirement holds the cancelled slot until explicit recovery", async () => {
  using dir = replayDirectory();
  const gate = new AbortController();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {
    release: ({ bundle = "" }: JsonObject) => {
      if (!gate.signal.aborted) {
        return { ok: false, error: "BACKEND_DENIED", reason: "release blocked" };
      }
      return { ok: true, result: { bundle, ids: ["slot"], released: true } };
    },
  });
  using db = new WorkflowStore(":memory:");
  const groups = new BatchRunner(db, controller(db, dir.path), new AbortController().signal);
  const run = activate(db);
  const rows = new Endpoints(db);
  await expect(submit(groups, { action: "withdraw", id, slotId })).rejects.toThrow("release blocked");
  gate.abort();
  expect(rows.read(run)?.cancelled).toBe(true);
  expect(rows.read(run)?.settled).toBeUndefined();
  const store = new Batches(db);
  expect(store.read(id)?.slots.at(0)?.state).toBe("withdrawing");
  await groups.submit({ action: "recover", id });
  expect(rows.read(run)?.settled).toBe(true);
  expect(store.read(id)?.slots.at(0)?.state).toBe("cancelled");
});

test("restarting during a dispute retires the endpoint without erasing uncertainty", async () => {
  using dir = replayDirectory();
  const path = `${dir.path}/workflows.sqlite`;
  let run: string;
  {
    using db = new WorkflowStore(path);
    run = activate(db);
    const store = new Batches(db);
    store.dispute(run);
    expect(store.read(id)?.slots.at(0)).toMatchObject({
      state: "withdrawing",
      disposition: "uncertain",
    });
  }
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using db = new WorkflowStore(path);
  const groups = new BatchRunner(db, controller(db, dir.path), new AbortController().signal);
  await groups.submit({ action: "recover", id });
  expect(new Endpoints(db).read(run)?.settled).toBe(true);
  const store = new Batches(db);
  const held = { run, state: "quarantined", disposition: "uncertain" };
  expect(store.read(id)?.slots.at(0)).toMatchObject(held);
  await groups.submit({ action: "cancel", id });
  await groups.submit({ action: "recover", id });
  expect(store.read(id)?.slots.at(0)).toMatchObject(held);
});

test("only settlement of the exact quarantined run permits abandonment and reuse", async () => {
  using dir = replayDirectory();
  using _daemon = standIn(dir.path, Object.values(MANAGED_CAPABILITY), {});
  using db = new WorkflowStore(":memory:");
  const managed = controller(db, dir.path);
  const groups = new BatchRunner(db, managed, new AbortController().signal);
  const originalRun = activate(db);
  const store = new Batches(db);
  store.finish(originalRun, { disposition: "uncertain", isQuarantined: true });
  const abandon = { action: "abandon", id, slotId, originalRun };
  const slot = `Slot ${slotId} of batch ${id}`;
  const held = `${slot}: the tools of run ${originalRun} are not confirmed stopped. seatd take ${id} stops them and closes the slot`;
  await expect(submit(groups, abandon)).rejects.toThrow(held);
  expect(store.read(id)?.slots.at(0)?.state).toBe("quarantined");

  await managed.submit({ action: "cancel", id: originalRun });
  expect(new Endpoints(db).read(originalRun)?.settled).toBe(true);
  const endpointsForRun = new Endpoints(db);
  const retired = endpointsForRun.read(originalRun);
  if (retired?.isRetired !== true) {
    throw new Error("Missing retirement evidence");
  }
  endpointsForRun.save({ ...retired, isRetired: false });
  await expect(submit(groups, abandon)).rejects.toThrow(held);
  endpointsForRun.save(retired);
  const stale = "batch:stale";
  new Endpoints(db).save({ run: stale, key: "old", plan, subject, started: 1, settled: true });
  await expect(submit(groups, { ...abandon, originalRun: stale })).rejects.toThrow(
    `${slot} is held by run ${originalRun}, not ${stale}. To close it: seatd abandon ${id} ${slotId} ${originalRun}`,
  );
  expect(store.read(id)?.slots.at(0)?.state).toBe("quarantined");
  await groups.submit(abandon);
  expect(store.read(id)?.slots.at(0)?.disposition).toBe("uncertain");
  // A second abandon of the same slot finds it closed and says so.
  await expect(submit(groups, abandon)).rejects.toThrow(
    `${slot} is settled: only a slot that ended uncertain is abandoned`,
  );
  store.admit("next", plan, batch);
  store.claim();
  expect(store.read("next")?.slots.at(0)?.state).toBe("active");
});

test("observations and projections require a slot even for a single-slot batch", async () => {
  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const groups = new BatchRunner(db, controller(db, dir.path), new AbortController().signal);
  new Batches(db).admit(id, plan, batch);
  const observation = {
    id: "record",
    producer: "reader",
    generation: 1,
    subject,
    version: 1,
    reference: "page-record",
    isPositive: true,
  };
  const projection = { consumer: "reader", through: 1 };
  await expect(submit(groups, { action: "observe", id, observation })).rejects.toThrow();
  await expect(submit(groups, { action: "project", id, projection })).rejects.toThrow();
});
