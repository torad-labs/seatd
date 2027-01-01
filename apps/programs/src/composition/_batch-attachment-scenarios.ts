import type { Fields } from "@seatd/program/program";
import { type ProgramPlan, verifyBatch } from "@seatd/program/reactions";
import { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { childResult } from "../run/child-result.policy.ts";
import { replay } from "../run/reactions.policy.ts";
import {
  admitAndDispatchInitial,
  advanceParentToSentAttachment,
  REVISION_ANSWERED,
  REVISION_CLOSED,
  REVISION_DISPATCHED,
  STEPS_RUN,
} from "./_batch-attachment-fixtures.ts";
import { returnChild } from "./attachment-continuation.ts";
import { evaluateSettledBatch } from "./batch-evaluation.ts";

const SINGLE_LOSS = 0.19;
const BATCH_ONE_LOSS = 0.14;
const BATCH_TWO_LOSS = 0.28;

function settleChildRunInStore(
  store: WorkflowStore,
  childPlan: ProgramPlan,
  options: { readonly run: string; readonly checkpointPath: string; readonly valLoss: number },
): void {
  const at = Date.now();
  const { rows, journal } = admitAndDispatchInitial(store, childPlan, {
    run: options.run,
    key: options.run,
    capId: "drill",
    at,
  });
  const stepReq = journal.read(options.run).cut.request;
  if (stepReq === undefined) {
    throw new Error("Expected drill.step request");
  }
  const fields = { checkpointPath: options.checkpointPath, valLoss: options.valLoss };
  const receipt = { request: stepReq, application: `drill:${options.run}`, outcome: "stepped", fields };
  journal.commit(options.run, REVISION_DISPATCHED, { at, input: { kind: "receipt", receipt } });
  journal.commit(options.run, REVISION_ANSWERED, { at, input: { kind: "reduce" } });
  journal.commit(options.run, REVISION_CLOSED, { at, input: { kind: "settleCleanup", result: "proven" } });
  const existing = rows.read(options.run);
  if (existing !== undefined) {
    rows.save({ ...existing, settled: true, isRetired: true });
  }
}

function runSingleReturnScenario(
  childPlan: ProgramPlan,
  parentPlan: ProgramPlan,
): {
  readonly isDelivered: boolean;
  readonly disposition: string | undefined;
  readonly values: Fields | undefined;
} {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  advanceParentToSentAttachment(store, parentPlan, {
    run: "single-return-parent",
    proposal: JSON.stringify(childPlan),
    batch: "",
  });
  const req = journal.read("single-return-parent").cut.request;
  if (req === undefined) {
    throw new Error("Missing single attachment request");
  }
  const link = links.continueRun(req, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  settleChildRunInStore(store, childPlan, {
    run: link.child,
    checkpointPath: "/ckpt/single.pt",
    valLoss: SINGLE_LOSS,
  });
  const outcome = childResult(journal.read(link.child).cut);
  const isDelivered = returnChild({ store, links, rows, journal }, link, outcome);
  const parentState = journal.read("single-return-parent");
  journal.commit("single-return-parent", parentState.revision, { at: Date.now(), input: { kind: "reduce" } });
  const closed = replay(journal.history("single-return-parent"));
  return { isDelivered, disposition: closed.disposition, values: closed.values };
}

function settleBatchSlots(
  store: WorkflowStore,
  batches: Batches,
  options: {
    readonly batchId: string;
    readonly childPlan: ProgramPlan;
    readonly manifest: ReturnType<typeof verifyBatch>;
  },
): void {
  const [firstSlot, secondSlot] = batches.admit(options.batchId, options.childPlan, options.manifest).slots;
  if (firstSlot === undefined) {
    throw new Error("Expected first batch slot");
  }
  batches.claim();
  settleChildRunInStore(store, options.childPlan, {
    run: firstSlot.run,
    checkpointPath: "/ckpt/batch-win.pt",
    valLoss: BATCH_ONE_LOSS,
  });
  batches.finish(firstSlot.run, { disposition: "success", isQuarantined: false });
  if (secondSlot !== undefined) {
    settleChildRunInStore(store, options.childPlan, {
      run: secondSlot.run,
      checkpointPath: "/ckpt/batch-second.pt",
      valLoss: BATCH_TWO_LOSS,
    });
    batches.finish(secondSlot.run, { disposition: "failure", isQuarantined: false });
  }
}

function runBatchReturnScenario(
  slotCount: number,
  options: { readonly childPlan: ProgramPlan; readonly parentPlan: ProgramPlan },
): {
  readonly isDelivered: boolean;
  readonly winningSlots: unknown;
  readonly disposition: string | undefined;
  readonly values: Fields | undefined;
  readonly parsedResultsCount: number;
} {
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const journal = new ReactionStore(store);
  const links = new Links(store);
  const batches = new Batches(store);
  const slots = Array.from({ length: slotCount }, (_, idx) => ({
    id: `slot-${String(idx)}`,
    subject: `subj-${String(idx)}`,
  }));
  const manifest = verifyBatch(options.childPlan, {
    version: 1,
    slots,
    capacity: slotCount,
    maxActions: slotCount * STEPS_RUN,
    completion: { minimumSuccesses: 1 },
  });
  const parentRun = `batch-parent-${String(slotCount)}`;
  advanceParentToSentAttachment(store, options.parentPlan, {
    run: parentRun,
    proposal: JSON.stringify(options.childPlan),
    batch: JSON.stringify(manifest),
  });
  const req = journal.read(parentRun).cut.request;
  if (req === undefined) {
    throw new Error("Missing batch attachment request");
  }
  const link = links.continueRun(req, rows.broker);
  if (link instanceof Error) {
    throw link;
  }
  settleBatchSlots(store, batches, { batchId: link.child, childPlan: options.childPlan, manifest });
  const batchResult = evaluateSettledBatch(link, batches, { rows, journal });
  if (batchResult === "pending" || batchResult === "expired") {
    throw new Error("Expected settled batch outcome");
  }
  const isDelivered = returnChild({ store, links, rows, journal }, link, batchResult);
  const parentState = journal.read(parentRun);
  const winningSlots = parentState.cut.receipt?.fields?.winningSlots;
  journal.commit(parentRun, parentState.revision, { at: Date.now(), input: { kind: "reduce" } });
  const closed = replay(journal.history(parentRun));
  const rawResultsJson = closed.values?.resultsJson;
  let resultsJsonText = "[]";
  if (typeof rawResultsJson === "string") {
    resultsJsonText = rawResultsJson;
  }
  const parsedResults: unknown = JSON.parse(resultsJsonText);
  let parsedResultsCount = -1;
  if (Array.isArray(parsedResults)) {
    parsedResultsCount = parsedResults.length;
  }
  return {
    isDelivered,
    winningSlots,
    disposition: closed.disposition,
    values: closed.values,
    parsedResultsCount,
  };
}

export { BATCH_ONE_LOSS, runBatchReturnScenario, runSingleReturnScenario, SINGLE_LOSS };
