import type { Fields } from "@seatd/program/reactions";
import type { Batches } from "../adapters/sqlite/batches.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { Links } from "../adapters/sqlite/links.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { SpawnedLoopRecord, SpawnedLoopStore } from "../adapters/sqlite/spawned-loops.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Cut } from "../run/reactions.types.ts";
import { retireIdleServiceProvider } from "../run/service-idle-shutdown.service.ts";
import type { BatchRunner } from "./batch-runner.ts";
import type { runCoordinator } from "./run-coordinator.ts";
import {
  buildBatchSummaryFields,
  buildSingleSummaryFields,
  collectServiceCapabilities,
} from "./spawned-loop-proposal.ts";

interface LoopTreeContext {
  readonly root: string;
  readonly store: WorkflowStore;
  readonly links: Links;
  readonly loops: SpawnedLoopStore;
  readonly rows: Endpoints;
  readonly batches: Batches;
  readonly journal: ReturnType<typeof reactions>;
  readonly managed: ReturnType<typeof runCoordinator>;
  readonly groups: BatchRunner;
  notifySettledWaiters(runId: string): void;
}

function parentExecutionIds(batches: Batches, record: SpawnedLoopRecord): string[] {
  if (!record.isBatch) {
    return [record.child];
  }
  const slots = batches.read(record.child)?.slots ?? [];
  return [record.child, ...slots.map((slot) => slot.run)];
}

function subtreeOf(
  ctx: Pick<LoopTreeContext, "loops" | "batches">,
  rootChild: string,
  options: { readonly shouldIncludeRoot: boolean },
): SpawnedLoopRecord[] {
  const rootRecord = ctx.loops.read(rootChild);
  if (rootRecord === undefined) {
    return [];
  }
  const ordered: SpawnedLoopRecord[] = [];
  const seen = new Set<string>();
  const visit = (current: SpawnedLoopRecord, isRoot: boolean): void => {
    if (seen.has(current.child)) {
      return;
    }
    seen.add(current.child);
    for (const child of ctx.loops.childrenOf(parentExecutionIds(ctx.batches, current))) {
      visit(child, false);
    }
    if (!isRoot || options.shouldIncludeRoot) {
      ordered.push(current);
    }
  };
  visit(rootRecord, true);
  return ordered;
}

function findOwningBatchLoop(
  ctx: Pick<LoopTreeContext, "loops" | "batches">,
  slotRun: string,
): SpawnedLoopRecord | undefined {
  return ctx.loops.openLoops().find((candidate) => {
    if (!candidate.isBatch) {
      return false;
    }
    const slots = ctx.batches.read(candidate.child)?.slots ?? [];
    return slots.some((slot) => slot.run === slotRun);
  });
}

function isLoopControlledBy(
  ctx: Pick<LoopTreeContext, "loops" | "batches">,
  childRunId: string,
  options: { readonly callerRun: string },
): boolean {
  const visited = new Set<string>();
  let current = ctx.loops.read(childRunId);
  while (current !== undefined && !visited.has(current.child)) {
    visited.add(current.child);
    if (current.parent === options.callerRun) {
      return true;
    }
    let next = ctx.loops.read(current.parent);
    if (next === undefined && current.parent.startsWith("batch:")) {
      next = findOwningBatchLoop(ctx, current.parent);
    }
    current = next;
  }
  return false;
}

function collectClosingRunIds(
  batches: Batches,
  records: readonly SpawnedLoopRecord[],
  options?: { readonly extra?: ReadonlySet<string> },
): Set<string> {
  const ids = new Set<string>(options?.extra ?? []);
  for (const record of records) {
    for (const executionId of parentExecutionIds(batches, record)) {
      ids.add(executionId);
    }
  }
  return ids;
}

async function retireLoopServices(
  ctx: Pick<LoopTreeContext, "root" | "rows">,
  records: readonly SpawnedLoopRecord[],
  options: { readonly signal: AbortSignal; readonly closingRuns: ReadonlySet<string> },
): Promise<void> {
  const serviceCaps = collectServiceCapabilities(records);
  const retireAt = async (index: number): Promise<void> => {
    const cap = serviceCaps[index];
    if (cap === undefined) {
      return;
    }
    await retireIdleServiceProvider({ root: ctx.root, rows: ctx.rows, signal: options.signal }, cap, {
      closingRuns: options.closingRuns,
    });
    return await retireAt(index + 1);
  };
  await retireAt(0);
}

async function closeLoopSubtree(
  ctx: LoopTreeContext,
  rootChild: string,
  options: {
    readonly signal: AbortSignal;
    readonly finalState: "cancelled" | "settled";
    readonly shouldIncludeRoot: boolean;
    readonly extraClosingRuns?: ReadonlySet<string>;
  },
): Promise<void> {
  const records = subtreeOf(ctx, rootChild, { shouldIncludeRoot: options.shouldIncludeRoot });
  if (records.length === 0) {
    return;
  }
  for (const record of records) {
    if (record.state === "running") {
      ctx.loops.markState(record.child, options.finalState);
    }
  }
  const cancelAt = async (index: number): Promise<void> => {
    const entry = records[index];
    if (entry === undefined) {
      return;
    }
    if (entry.isBatch) {
      if (ctx.batches.read(entry.child) !== undefined) {
        await ctx.groups.submit({ id: entry.child, action: "cancel" });
      }
    } else {
      const row = ctx.rows.read(entry.child);
      if (row !== undefined && !row.settled) {
        await ctx.managed.submit({ id: entry.child, action: "cancel" });
      }
      ctx.notifySettledWaiters(entry.child);
    }
    return await cancelAt(index + 1);
  };
  await cancelAt(0);
  const closingRuns = collectClosingRunIds(ctx.batches, records, {
    ...(options.extraClosingRuns !== undefined && { extra: options.extraClosingRuns }),
  });
  await retireLoopServices(ctx, records, { signal: options.signal, closingRuns });
}

function summaryForLoop(
  ctx: Pick<LoopTreeContext, "batches" | "rows" | "journal">,
  record: SpawnedLoopRecord,
): Fields {
  if (record.isBatch) {
    return buildBatchSummaryFields(record.child, ctx.batches.read(record.child));
  }
  const row = ctx.rows.read(record.child);
  let cut: Cut | undefined;
  if (row?.live !== undefined) {
    ({ cut } = ctx.journal.read(record.child));
  }
  return buildSingleSummaryFields(record.child, { row, cut });
}

async function deliverLoopWake(
  ctx: LoopTreeContext,
  record: SpawnedLoopRecord,
  options: { readonly signal: AbortSignal },
): Promise<void> {
  if (record.wakeScope.length === 0 || record.wakeEvent.length === 0) {
    ctx.loops.clearWakePending(record.child);
    return;
  }
  const parentRow = ctx.rows.read(record.parent);
  if (
    parentRow === undefined ||
    parentRow.settled === true ||
    parentRow.cancelled === true ||
    parentRow.live === undefined ||
    ctx.journal.read(record.parent).cut.phase === "closed"
  ) {
    ctx.loops.clearWakePending(record.child);
    return;
  }
  options.signal.throwIfAborted();
  const summaryFields = summaryForLoop(ctx, record);
  await ctx.managed.submit({
    id: record.parent,
    action: "keyed",
    keyed: {
      scope: record.wakeScope,
      key: record.wakeKey,
      event: record.wakeEvent,
      eventId: `loop:${record.child}`,
      payload: { ...summaryFields, wakeKey: record.wakeKey },
    },
  });
  options.signal.throwIfAborted();
  ctx.loops.clearWakePending(record.child);
}

export type { LoopTreeContext };
export {
  closeLoopSubtree,
  collectClosingRunIds,
  deliverLoopWake,
  isLoopControlledBy,
  retireLoopServices,
  subtreeOf,
  summaryForLoop,
};
