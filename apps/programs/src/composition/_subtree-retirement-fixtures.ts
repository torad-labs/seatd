import { verifyBatch } from "@seatd/program/reactions";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  type buildChildAndParentPlans,
  REVISION_ANSWERED,
  REVISION_CLOSED,
  REVISION_DISPATCHED,
  STEPS_RUN,
} from "./_batch-attachment-fixtures.ts";

const LOOP_DEADLINE_OFFSET_MS = 60_000;
const TWO_SLOTS = 2;
const SAMPLE_VAL_LOSS = 0.2;

type BuiltPlans = ReturnType<typeof buildChildAndParentPlans>;

function settleSlotRun(store: WorkflowStore, childPlan: BuiltPlans["childPlan"], slotRun: string): void {
  const at = Date.now();
  const { rows, journal } = admitAndDispatchInitial(store, childPlan, {
    run: slotRun,
    key: slotRun,
    capId: "drill",
    at,
  });
  const req = journal.read(slotRun).cut.request;
  if (req === undefined) {
    throw new Error("Expected drill.step request");
  }
  const receipt = {
    request: req,
    application: `drill:${slotRun}`,
    outcome: "stepped",
    fields: { checkpointPath: "/ckpt/a.pt", valLoss: SAMPLE_VAL_LOSS },
  };
  journal.commit(slotRun, REVISION_DISPATCHED, { at, input: { kind: "receipt", receipt } });
  journal.commit(slotRun, REVISION_ANSWERED, { at, input: { kind: "reduce" } });
  journal.commit(slotRun, REVISION_CLOSED, { at, input: { kind: "settleCleanup", result: "proven" } });
  const existing = rows.read(slotRun);
  if (existing !== undefined) {
    rows.save({ ...existing, settled: true, isRetired: true });
  }
}

function seedNestedSubtree(
  store: WorkflowStore,
  plans: BuiltPlans,
): { readonly linkChild: string; readonly slot0Run: string; readonly slot1Run: string } {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const batches = new Batches(store);
  const loops = new SpawnedLoopStore(store);
  const manifest = verifyBatch(plans.childPlan, {
    version: 1,
    slots: [
      { id: "slot-0", subject: "s0" },
      { id: "slot-1", subject: "s1" },
    ],
    capacity: TWO_SLOTS,
    maxActions: TWO_SLOTS * STEPS_RUN,
    completion: { minimumSuccesses: 1 },
  });
  advanceParentToSentAttachment(store, plans.parentPlan, {
    run: "parent-tree",
    proposal: JSON.stringify(plans.childPlan),
    batch: JSON.stringify(manifest),
  });
  const req = journal.read("parent-tree").cut.request;
  if (req === undefined) {
    throw new Error("Missing attachment request");
  }
  const link = links.continueRun(req, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  const group = batches.admit(link.child, plans.childPlan, manifest);
  batches.claim();
  const [slot0, slot1] = group.slots;
  if (slot0 === undefined || slot1 === undefined) {
    throw new Error("Expected two batch slots");
  }
  loops.register({
    child: "loop-child-1",
    parent: "parent-tree",
    operation: "op-loop",
    kind: "loop",
    subject: "loop-subj",
    isBatch: false,
    batchJson: null,
    escrow: { proposals: 1, children: 1, actions: TWO_SLOTS },
    wakeScope: "w",
    wakeKey: "k",
    wakeEvent: "loopDone",
    isWakePending: false,
    deadline: Date.now() + LOOP_DEADLINE_OFFSET_MS,
    state: "running",
    plan: plans.childPlan,
  });
  return { linkChild: link.child, slot0Run: slot0.run, slot1Run: slot1.run };
}

function retireParentAndDescendants(
  store: WorkflowStore,
  childPlan: BuiltPlans["childPlan"],
  ids: { readonly slot0Run: string; readonly slot1Run: string },
): void {
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const batches = new Batches(store);
  const loops = new SpawnedLoopStore(store);
  settleSlotRun(store, childPlan, ids.slot0Run);
  batches.finish(ids.slot0Run, { disposition: "success", isQuarantined: false });
  settleSlotRun(store, childPlan, ids.slot1Run);
  batches.finish(ids.slot1Run, { disposition: "invalidated", isQuarantined: true });
  settleSlotRun(store, childPlan, "loop-child-1");
  loops.markState("loop-child-1", "settled");
  links.cancel("parent-tree");
  const parentRow = rows.read("parent-tree");
  if (parentRow === undefined) {
    throw new Error("Missing parent row");
  }
  const { revision } = journal.read("parent-tree");
  journal.capture("parent-tree", {
    input: { kind: "invalidate", reason: "cancelled", version: 1 },
    at: Date.now(),
  });
  journal.commit("parent-tree", revision + 1, {
    at: Date.now(),
    input: { kind: "settleCleanup", result: "proven" },
  });
  rows.save({ ...parentRow, settled: true, isRetired: true });
}

export { retireParentAndDescendants, seedNestedSubtree };
