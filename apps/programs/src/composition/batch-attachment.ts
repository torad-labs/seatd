import type { BatchRecord } from "../adapters/sqlite/batch-summary.sqlite.ts";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Link, Links } from "../adapters/sqlite/links.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { isReadyChildLink } from "./attachment-selection.ts";
import type { BatchRunner } from "./batch-runner.ts";
import { isInFlightChildStillLive } from "./child-liveness.ts";
import type { runCoordinator } from "./run-coordinator.ts";
import { subtreeRetirement } from "./subtree-retirement.ts";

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

interface BatchAttachmentDriver {
  readonly links: Links;
  readonly batches: Batches;
  readonly journal: ReactionStore;
  readonly groups: BatchRunner;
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
  if (!isReadyChildLink(link, driver.journal.read(link.id).cut, existingBatch !== undefined)) {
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

const OPEN_BATCH_SLOT_STATES = new Set(["active", "queued", "withdrawing", "quarantined"]);

function clearRetiredAttachedQuarantine(ctx: SubtreeCancelContext, batchId: string): void {
  if (!batchId.startsWith("child:")) {
    return;
  }
  const record = ctx.batches.read(batchId);
  if (record === undefined) {
    return;
  }
  for (const slot of record.slots) {
    if (slot.state === "quarantined" && subtreeRetirement(ctx.store, slot.run).isSubtreeRetired) {
      ctx.batches.cancel(batchId, slot.id);
      ctx.batches.finish(slot.run, { disposition: "uncertain", isQuarantined: false });
    }
  }
}

async function cancelBatchIds(ctx: SubtreeCancelContext, batchIds: readonly string[]): Promise<unknown[]> {
  const errors: unknown[] = [];
  await batchIds.reduce(async (prior, batchId) => {
    await prior;
    try {
      await ctx.groups.submit({ id: batchId, action: "cancel" });
      clearRetiredAttachedQuarantine(ctx, batchId);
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
  readonly journal: ReactionStore;
  readonly groups: BatchRunner;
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
    if (batchRecord.slots.some((slot) => OPEN_BATCH_SLOT_STATES.has(slot.state))) {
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
    cancelBatchIds(ctx, batchStops),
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

const CLOSED_LINK_STATES = new Set(["returned", "cancelled", "failed"]);

/** Stops attachments still open (or cancelled with an unretired subtree) under a closing parent. */
async function closeOpenAttachments(ctx: SubtreeCancelContext, parentRun: string): Promise<void> {
  const targets = ctx.links
    .list(parentRun)
    .filter(
      (link) =>
        !CLOSED_LINK_STATES.has(link.state) ||
        (link.state === "cancelled" && !subtreeRetirement(ctx.store, link.child).isSubtreeRetired),
    );
  if (targets.length === 0) {
    return;
  }
  for (const link of targets) {
    ctx.unschedule(link.child);
  }
  ctx.links.cancel(parentRun);
  const errors: unknown[] = [];
  await Promise.all(
    targets.map(async (link) => {
      try {
        await cancelAttachmentSubtree(ctx, link.child);
      } catch (error) {
        errors.push(error);
      }
    }),
  );
  if (errors.length > 0) {
    throw new AggregateError(errors, "Open attachment cleanup failed");
  }
}

interface SingleAttachmentDriver {
  readonly root?: string;
  readonly store?: WorkflowStore;
  readonly links: Links;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly managed: ReturnType<typeof runCoordinator>;
  readonly signal: AbortSignal;
  schedule(link: Link): void;
  fail(link: Link): Promise<void>;
  deliver(link: Link): Promise<void>;
}

async function hasUnsettledInFlightFailure(
  driver: SingleAttachmentDriver,
  child: string,
  deadline: number,
): Promise<boolean> {
  const latest = driver.rows.read(child);
  if (latest === undefined || latest.settled === true) {
    return false;
  }
  if (latest.fault !== undefined) {
    return true;
  }
  if (latest.live === undefined || driver.journal.read(child).cut.phase !== "sent") {
    return false;
  }
  return !(await isInFlightChildStillLive(driver, child, { deadline }));
}

async function driveSingleAttachment(driver: SingleAttachmentDriver, link: Link): Promise<void> {
  const { child, id, plan, deadline } = link;
  if (driver.links.parent(child)?.state !== "running") {
    return;
  }
  const hasStarted = driver.rows.read(child) !== undefined;
  if (!isReadyChildLink(link, driver.journal.read(id).cut, hasStarted)) {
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
    if (await isInFlightChildStillLive(driver, child, { deadline })) {
      driver.schedule(link);
      return;
    }
    return driver.fail(link);
  }
  driver.signal.throwIfAborted();
  if (await hasUnsettledInFlightFailure(driver, child, deadline)) {
    return driver.fail(link);
  }
  await driver.deliver(link);
}

export type { SingleAttachmentDriver, SubtreeCancelContext };
export { cancelAttachmentSubtree, closeOpenAttachments, driveBatchAttachment, driveSingleAttachment };
