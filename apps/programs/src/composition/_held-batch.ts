import type { Batch } from "@seatd/program/reactions";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { workerPlan } from "./_inspection.ts";
import { BatchRunner } from "./batch-runner.ts";
import { runCoordinator } from "./run-coordinator.ts";

const id = "pages";
const plan = workerPlan("isolated");
const reason = "release refused";

/** A batch of `count` slots named 0, 1, …: one at a time unless `more` says otherwise. */
function pages(count: number, more?: Partial<Pick<Batch, "capacity" | "completion">>): Batch {
  return {
    version: 1,
    slots: Array.from({ length: count }, (_, index) => ({ id: String(index), subject: `page ${index}` })),
    capacity: 1,
    maxActions: 1,
    ...more,
  };
}

/** The run of slot `slot` of the batch. */
function runOf(db: WorkflowStore, slot: number): string {
  const found = new Batches(db).read(id)?.slots.at(slot)?.run;
  if (found === undefined) {
    throw new Error(`Missing slot ${slot}`);
  }
  return found;
}

/** Admits the batch, starts what its capacity allows and ends its first slot with success while its worker was never confirmed stopped. */
function firstSlotHeld(db: WorkflowStore, batch: Batch): string {
  const queue = new Batches(db);
  queue.admit(id, plan, batch);
  queue.claim();
  const first = runOf(db, 0);
  new Endpoints(db).save({
    run: first,
    key: "first",
    plan,
    subject: "page 0",
    started: 1,
    settled: true,
    isRetired: false,
    cleanupFault: { reason, at: 1, held: [{ tool: "worker", seat: "worker", episode: "seat_1" }] },
  });
  queue.finish(first, { disposition: "success", isQuarantined: false });
  return first;
}

/** A batch runner on its own run coordinator in `root`. `stop` ends both. */
function runnerIn(
  db: WorkflowStore,
  root: string,
  options?: { readonly shouldDeferPump?: boolean },
): { readonly groups: BatchRunner; readonly stop: AbortController } {
  const stop = new AbortController();
  const managed = runCoordinator(db, root, {
    signal: stop.signal,
    changed: () => undefined,
    failed(error: unknown): never {
      throw error;
    },
  });
  return { groups: new BatchRunner(db, managed, stop.signal, options), stop };
}

export { firstSlotHeld, id, pages, plan, reason, runnerIn, runOf };
