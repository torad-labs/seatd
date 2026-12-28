import type { Batch } from "@seatd/program/reactions";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { reactions } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { readPeerEvents } from "./_late-cleanup-restart.ts";

const BATCH_POLL_MS = 25;
const BATCH_WAIT_TIMEOUT_MS = 45_000;
const QUIET_VERIFY_MS = 180;
const BATCH_CAPACITY = 1;
const BATCH_MAX_ACTIONS = 6;
const BATCH_MIN_SUCCESSES = 2;

const TWO_SLOT_BATCH: Batch = {
  version: 1,
  capacity: BATCH_CAPACITY,
  maxActions: BATCH_MAX_ACTIONS,
  completion: { minimumSuccesses: BATCH_MIN_SUCCESSES },
  slots: [
    { id: "slot-1", subject: "job-1" },
    { id: "slot-2", subject: "job-2" },
  ],
};

interface HeldSlotState {
  readonly slotOneRun: string;
  readonly childRun: string;
  readonly parentValues: Readonly<Record<string, unknown>>;
  readonly childIsRetired: boolean | undefined;
  readonly childIsRetiring: boolean | undefined;
  readonly childCleanup: string | undefined;
  readonly slotStates: readonly string[];
}

interface HeldSlotSnapshot extends HeldSlotState {
  readonly jobTwoEventCount: number;
}

interface CompletedBatchSnapshot {
  readonly slotStates: readonly string[];
  readonly slotDispositions: readonly (string | undefined)[];
  readonly childIsRetired: boolean | undefined;
  readonly childIsRetiring: boolean | undefined;
  readonly childCleanup: string | undefined;
  readonly childDisposition: string | undefined;
  readonly isJobTwoAfterJobOneExit: boolean;
}

function readHeldSlotState(root: string, batchId: string): HeldSlotState | null {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const record = new Batches(store).read(batchId);
  const slotOne = record?.slots[0];
  if (!slotOne) {
    return null;
  }
  const rows = new Endpoints(store);
  const parentRow = rows.read(slotOne.run);
  if (parentRow?.settled !== true) {
    return null;
  }
  const [childLink] = new Links(store).list(slotOne.run);
  if (childLink?.state !== "returned") {
    return null;
  }
  const journal = reactions(store);
  const parentCut = journal.read(slotOne.run).cut;
  const childRow = rows.read(childLink.child);
  const childCut = journal.read(childLink.child).cut;
  return {
    slotOneRun: slotOne.run,
    childRun: childLink.child,
    parentValues: parentCut.values ?? {},
    childIsRetired: childRow?.isRetired,
    childIsRetiring: childRow?.isRetiring,
    childCleanup: childCut.cleanup,
    slotStates: (record?.slots ?? []).map((slot) => slot.state),
  };
}

async function waitForHeldBatchSlot(
  root: string,
  home: string,
  options: { readonly batchId: string },
): Promise<HeldSlotSnapshot> {
  const deadline = Date.now() + BATCH_WAIT_TIMEOUT_MS;
  async function poll(): Promise<HeldSlotState> {
    const found = readHeldSlotState(root, options.batchId);
    if (found !== null) {
      return found;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for held batch slot in ${options.batchId}`);
    }
    await Bun.sleep(BATCH_POLL_MS);
    return await poll();
  }
  await poll();
  await Bun.sleep(QUIET_VERIFY_MS);
  const verified = readHeldSlotState(root, options.batchId);
  if (verified === null) {
    throw new Error(`Held batch slot state disappeared in ${options.batchId}`);
  }
  const events = await readPeerEvents(home);
  const jobTwoEventCount = events.filter((entry) => entry.name === "job-2").length;
  return { ...verified, jobTwoEventCount };
}

async function waitForBatchSettledInStore(
  root: string,
  home: string,
  options: { readonly batchId: string; readonly childRun: string },
): Promise<CompletedBatchSnapshot> {
  const deadline = Date.now() + BATCH_WAIT_TIMEOUT_MS;
  async function poll(): Promise<void> {
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const record = new Batches(store).read(options.batchId);
      if (record?.slots.every((slot) => slot.state === "settled")) {
        return;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for batch ${options.batchId} to settle`);
    }
    await Bun.sleep(BATCH_POLL_MS);
    return await poll();
  }
  await poll();
  const events = await readPeerEvents(home);
  const jobOneExit = events.find((entry) => entry.ev === "exited" && entry.name === "job-1");
  const jobTwoStart = events.find((entry) => entry.ev === "start" && entry.name === "job-2");
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const record = new Batches(store).read(options.batchId);
  const childRow = new Endpoints(store).read(options.childRun);
  const childCut = reactions(store).read(options.childRun).cut;
  return {
    slotStates: (record?.slots ?? []).map((slot) => slot.state),
    slotDispositions: (record?.slots ?? []).map((slot) => slot.disposition),
    childIsRetired: childRow?.isRetired,
    childIsRetiring: childRow?.isRetiring,
    childCleanup: childCut.cleanup,
    childDisposition: childCut.disposition,
    isJobTwoAfterJobOneExit:
      jobOneExit !== undefined && jobTwoStart !== undefined && jobTwoStart.at >= jobOneExit.at,
  };
}

async function waitForChildRetiredInStore(root: string, childId: string): Promise<void> {
  const deadline = Date.now() + BATCH_WAIT_TIMEOUT_MS;
  async function poll(): Promise<void> {
    {
      using store = new WorkflowStore(`${root}/workflows.sqlite`);
      const row = new Endpoints(store).read(childId);
      const { cut } = reactions(store).read(childId);
      if (row?.fault !== undefined || cut.cleanup === "failed") {
        throw new Error(
          `Background retirement failed for ${childId}: ${row?.fault ?? `cleanup=${cut.cleanup ?? "unknown"}`}`,
        );
      }
      if (row?.isRetired === true && row.isRetiring === undefined && cut.cleanup === "proven") {
        return;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${childId} background retirement`);
    }
    await Bun.sleep(BATCH_POLL_MS);
    return await poll();
  }
  await poll();
}

export { TWO_SLOT_BATCH, waitForBatchSettledInStore, waitForChildRetiredInStore, waitForHeldBatchSlot };
