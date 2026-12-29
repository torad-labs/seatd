import type { Batch } from "@seatd/program/reactions";
import { Batches } from "../src/adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../src/adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../src/adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../src/adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../src/adapters/sqlite/workflows.sqlite.ts";
import { readPeerEvents } from "./_late-cleanup-restart.ts";
import { waitUntil } from "./_program-session.ts";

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

function readHeldSlotState(root: string, batchId: string): HeldSlotState | undefined {
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const record = new Batches(store).read(batchId);
  const slotOne = record?.slots[0];
  if (!slotOne) {
    return;
  }
  const rows = new Endpoints(store);
  const parentRow = rows.read(slotOne.run);
  if (parentRow?.settled !== true) {
    return;
  }
  const [childLink] = new Links(store).list(slotOne.run);
  if (childLink?.state !== "returned") {
    return;
  }
  const journal = new ReactionStore(store);
  const parentCut = journal.read(slotOne.run).cut;
  const childRow = rows.read(childLink.child);
  const childCut = journal.read(childLink.child).cut;
  return {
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
  await waitUntil(`held batch slot in ${options.batchId}`, () =>
    Promise.resolve(readHeldSlotState(root, options.batchId)),
  );
  await Bun.sleep(QUIET_VERIFY_MS);
  const verified = readHeldSlotState(root, options.batchId);
  if (verified === undefined) {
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
  await waitUntil(`batch ${options.batchId} to settle`, () => {
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    if (new Batches(store).read(options.batchId)?.slots.every((slot) => slot.state === "settled")) {
      return Promise.resolve(true);
    }
    return Promise.resolve(undefined);
  });
  const events = await readPeerEvents(home);
  const jobOneExit = events.find((entry) => entry.ev === "exited" && entry.name === "job-1");
  const jobTwoStart = events.find((entry) => entry.ev === "start" && entry.name === "job-2");
  using store = new WorkflowStore(`${root}/workflows.sqlite`);
  const record = new Batches(store).read(options.batchId);
  const childRow = new Endpoints(store).read(options.childRun);
  const childCut = new ReactionStore(store).read(options.childRun).cut;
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
  await waitUntil(`${childId} background retirement`, () => {
    using store = new WorkflowStore(`${root}/workflows.sqlite`);
    const row = new Endpoints(store).read(childId);
    const { cut } = new ReactionStore(store).read(childId);
    if (row?.fault !== undefined || cut.cleanup === "failed") {
      throw new Error(
        `Background retirement failed for ${childId}: ${row?.fault ?? `cleanup=${cut.cleanup ?? "unknown"}`}`,
      );
    }
    if (row?.isRetired === true && row.isRetiring === undefined && cut.cleanup === "proven") {
      return Promise.resolve(true);
    }
    return Promise.resolve(undefined);
  });
}

export { TWO_SLOT_BATCH, waitForBatchSettledInStore, waitForChildRetiredInStore, waitForHeldBatchSlot };
