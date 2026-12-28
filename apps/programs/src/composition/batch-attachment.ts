import {
  type BatchRecord,
  summary as batchSummaryOf,
  grade,
} from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { ChildResult } from "../run/child-result.types.ts";
import type { Cut } from "../run/reactions.types.ts";
import { isReadyChildLink } from "./attachment-selection.ts";
import type { BatchRunner } from "./batch-runner.ts";
import type { runCoordinator } from "./run-coordinator.ts";

const MAX_WINNING_SLOTS = 256;

function isBatchCancelled(record: BatchRecord): boolean {
  return record.slots.some(
    (slot) =>
      (slot.state === "cancelled" || slot.state === "withdrawing") && slot.disposition !== "early-stop",
  );
}

function canStartBatchLink(link: Link, cut: Cut, existingBatch: BatchRecord | undefined): boolean {
  const now = Date.now();
  let canReturn = cut.phase === "waiting";
  if (link.continuation) {
    canReturn = cut.phase === "sent" && cut.request?.operation === link.trigger;
  }
  if (!canReturn || now >= link.deadline) {
    return false;
  }
  if (existingBatch === undefined && now + link.plan.objective.timeoutMs > link.deadline) {
    return false;
  }
  return true;
}

function submitBatchLink(
  groups: BatchRunner,
  link: Link,
  existingBatch: BatchRecord | undefined,
): Promise<unknown> | undefined {
  if (existingBatch !== undefined) {
    return groups.submit({ id: link.child, action: "reconcile" });
  }
  if (link.batch === undefined) {
    return undefined;
  }
  return groups.submit({
    id: link.child,
    action: "batch",
    plan: link.plan,
    batch: { ...link.batch, completion: link.batch.completion ?? {} },
  });
}

function evaluateSettledBatch(link: Link, batches: Batches): ChildResult | "pending" {
  const record = batches.read(link.child);
  if (!record) {
    return "pending";
  }
  const view = batchSummaryOf(record);
  const wasCancelled = isBatchCancelled(record);
  if (view.counts.unresolved > 0) {
    if (wasCancelled) {
      return { status: "cancelled" };
    }
    const isHaltedWithQuarantine =
      !record.slots.some((slot) => slot.state === "active" || slot.state === "withdrawing") &&
      record.slots.some((slot) => slot.state === "quarantined");
    if (Date.now() >= link.deadline || isHaltedWithQuarantine) {
      return { status: "incomplete" };
    }
    return "pending";
  }
  if (wasCancelled) {
    return { status: "cancelled" };
  }
  if (Date.now() >= link.deadline) {
    return { status: "incomplete" };
  }
  const winningSlots = record.slots
    .filter((slot) => grade(slot) === "success")
    .map((slot) => slot.id)
    .slice(0, MAX_WINNING_SLOTS);
  const fields = {
    batchStatus: view.status,
    expected: view.counts.expected,
    success: view.counts.success,
    loss: view.counts.loss,
    graded: view.counts.graded,
    skipped: view.counts.skipped,
    invalid: view.counts.invalid,
    replacements: view.counts.replacements,
    winningSlots,
  };
  if (view.status === "complete" || view.status === "stopped" || view.status === "empty") {
    return { status: "success", reference: `batch:${link.digest}`, value: fields };
  }
  if (view.status === "insufficient" || view.status === "invalid") {
    return { status: "failure", value: fields };
  }
  return { status: "incomplete" };
}

interface BatchAttachmentDriver {
  readonly links: Links;
  readonly batches: Batches;
  readonly journal: ReturnType<typeof reactions>;
  readonly groups: BatchRunner | undefined;
  readonly signal: AbortSignal;
  schedule(link: Link): void;
  fail(link: Link): Promise<void>;
  deliver(link: Link): Promise<void>;
}

async function driveBatchAttachment(driver: BatchAttachmentDriver, link: Link): Promise<void> {
  if (driver.links.parent(link.child)?.state !== "running") {
    return;
  }
  const existingBatch = driver.batches.read(link.child);
  if (!(driver.groups && canStartBatchLink(link, driver.journal.read(link.id).cut, existingBatch))) {
    return driver.fail(link);
  }
  try {
    const submission = submitBatchLink(driver.groups, link, existingBatch);
    driver.schedule(link);
    await submission;
  } catch (error) {
    driver.signal.throwIfAborted();
    if (!(error instanceof Error)) {
      throw error;
    }
    return driver.fail(link);
  }
  driver.signal.throwIfAborted();
  await driver.deliver(link);
}

async function cancelBatchIds(
  groups: BatchRunner | undefined,
  batchIds: readonly string[],
): Promise<unknown[]> {
  const errors: unknown[] = [];
  await batchIds.reduce(async (prior, batchId) => {
    await prior;
    try {
      await groups?.submit({ id: batchId, action: "cancel" });
    } catch (error) {
      errors.push(error);
    }
  }, Promise.resolve());
  return errors;
}

interface SubtreeCancelContext {
  readonly store: WorkflowStore;
  readonly links: Links;
  readonly batches: Batches;
  readonly rows: Endpoints;
  readonly journal: ReturnType<typeof reactions>;
  readonly groups: BatchRunner | undefined;
  readonly managed: ReturnType<typeof runCoordinator>;
  readonly signal: AbortSignal;
  unschedule(child: string): void;
}

function freezeSubtree(
  ctx: SubtreeCancelContext,
  id: string,
  acc: { readonly stops: string[]; readonly batchStops: string[] },
  visited: Set<string>,
): void {
  if (visited.has(id)) {
    return;
  }
  visited.add(id);
  for (const link of ctx.links.list(id)) {
    ctx.unschedule(link.child);
    freezeSubtree(ctx, link.child, acc, visited);
  }
  ctx.links.cancel(id);
  const batchRecord = ctx.batches.read(id);
  if (batchRecord) {
    for (const slot of batchRecord.slots) {
      for (const link of ctx.links.list(slot.run)) {
        ctx.unschedule(link.child);
        freezeSubtree(ctx, link.child, acc, visited);
      }
      ctx.links.cancel(slot.run);
    }
    if (batchRecord.slots.some((slot) => ["active", "queued", "withdrawing"].includes(slot.state))) {
      acc.batchStops.push(id);
    }
  }
  const row = ctx.rows.read(id);
  if (row && !row.settled) {
    const isAlreadyClosed = row.live !== undefined && ctx.journal.read(id).cut.phase === "closed";
    if (!isAlreadyClosed) {
      ctx.rows.cancel(row, ctx.journal);
    }
    acc.stops.push(id);
  }
}

async function cancelAttachmentSubtree(ctx: SubtreeCancelContext, id: string): Promise<unknown> {
  const stops: string[] = [];
  const batchStops: string[] = [];
  ctx.store.db.transaction(() => freezeSubtree(ctx, id, { stops, batchStops }, new Set())).immediate();
  const stopErrors: unknown[] = [];
  const [batchErrors] = await Promise.all([
    cancelBatchIds(ctx.groups, batchStops),
    Promise.all(
      stops.map(async (run) => {
        try {
          await ctx.managed.submit({ id: run, action: "cancel" });
        } catch (error) {
          stopErrors.push(error);
        }
      }),
    ),
  ]);
  const errors = [...batchErrors, ...stopErrors];
  if (errors.length > 0) {
    throw new AggregateError(errors, "Attachment cleanup failed");
  }
  ctx.signal.throwIfAborted();
  return ctx.managed.submit({ action: "show", id });
}

interface SingleAttachmentDriver {
  readonly links: Links;
  readonly rows: Endpoints;
  readonly journal: ReturnType<typeof reactions>;
  readonly managed: ReturnType<typeof runCoordinator>;
  readonly signal: AbortSignal;
  schedule(link: Link): void;
  fail(link: Link): Promise<void>;
  deliver(link: Link): Promise<void>;
}

async function driveSingleAttachment(driver: SingleAttachmentDriver, link: Link): Promise<void> {
  const { child, id, plan, deadline } = link;
  if (driver.links.parent(child)?.state !== "running") {
    return;
  }
  if (!isReadyChildLink(link, driver.rows, { journal: driver.journal })) {
    return driver.fail(link);
  }
  try {
    const subject = link.subject ?? driver.journal.admission(id).input;
    const result = driver.managed.submit({ id: child, action: "run", plan, subject });
    driver.schedule(link);
    await result;
  } catch (error) {
    driver.signal.throwIfAborted();
    if (!(error instanceof Error)) {
      throw error;
    }
    const row = driver.rows.read(child);
    if (row?.live && driver.journal.read(child).cut.phase === "sent" && Date.now() < deadline) {
      driver.schedule(link);
      return;
    }
    return driver.fail(link);
  }
  driver.signal.throwIfAborted();
  await driver.deliver(link);
}

export { cancelAttachmentSubtree, driveBatchAttachment, driveSingleAttachment, evaluateSettledBatch };
