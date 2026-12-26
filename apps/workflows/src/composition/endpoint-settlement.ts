import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { drainClusterFinalizers, retireClusterCapabilities } from "../run/cluster-lifecycle.service.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import type { ServicePool } from "../run/service-pool.service.ts";
import { guardedJournal, isReadyToRetire, settleSingle } from "./endpoint-single.ts";

const MAX_DELAY = 2_147_483_647;

interface SettlementContext {
  readonly root: string;
  readonly rows: Endpoints;
  readonly servicePool: ServicePool;
  readonly journal: ReturnType<typeof reactions>;
  readonly host: { readonly signal: AbortSignal; changed(run: string): void };
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
}

function isMultiCap(row: Lifetime): boolean {
  return row.plan.caps !== undefined && row.plan.caps.length > 0;
}

function clusterContext(ctx: SettlementContext, signal: AbortSignal): ClusterRuntimeContext {
  return { root: ctx.root, rows: ctx.rows, broker: ctx.rows.broker, servicePool: ctx.servicePool, signal };
}

function earliestRunDeadline(ctx: SettlementContext, run: string, fallbackDeadline: number): number {
  let due = fallbackDeadline;
  if (ctx.journal.list().includes(run)) {
    const { cut } = ctx.journal.read(run);
    if (cut.deadline < due) {
      due = cut.deadline;
    }
    for (const record of Object.values(cut.awakeables ?? {})) {
      if (record.status === "pending" && record.deadline < due) {
        due = record.deadline;
      }
    }
  }
  return due;
}

function scheduleDeadline(
  ctx: SettlementContext,
  run: string,
  deadline: number,
  onWake: (id: string) => void,
): void {
  const effective = earliestRunDeadline(ctx, run, deadline);
  const delay = effective - Date.now();
  if (run.startsWith("batch:") || run.startsWith("child:")) {
    return;
  }
  const prior = ctx.timers.get(run);
  if (prior !== undefined) {
    clearTimeout(prior);
    ctx.timers.delete(run);
  }
  if (delay <= 0) {
    return;
  }
  const timer = setTimeout(
    () => {
      ctx.timers.delete(run);
      onWake(run);
    },
    Math.min(MAX_DELAY, delay),
  );
  ctx.timers.set(run, timer);
}

function isCleanDisposition(ctx: SettlementContext, row: Lifetime): boolean {
  if (row.fault !== undefined || row.cancelled === true || !row.live) {
    return false;
  }
  const { cut } = ctx.journal.read(row.run);
  return cut.disposition === "success" || cut.disposition === "graduated";
}

function currentRow(ctx: SettlementContext, run: string): Lifetime {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  return row;
}

async function settleRun(ctx: SettlementContext, row: Lifetime, deadline: number): Promise<void> {
  const { run } = row;
  const latest = currentRow(ctx, run);
  if (!isReadyToRetire(ctx.journal, deadline, latest)) {
    return;
  }
  let settleError: unknown;
  let isClean = isCleanDisposition(ctx, latest);
  if (isMultiCap(latest)) {
    const clusterCtx = clusterContext(ctx, ctx.host.signal);
    if (latest.live) {
      try {
        await drainClusterFinalizers(clusterCtx, latest, {
          journal: guardedJournal(ctx.journal, ctx.host.signal),
          primary: latest.live,
        });
      } catch (error) {
        settleError = error;
        isClean = false;
      }
    }
    try {
      await retireClusterCapabilities(clusterCtx, latest, { isClean });
    } catch (error) {
      settleError ??= error;
    }
  } else {
    try {
      await settleSingle(ctx, latest, { deadline, signal: ctx.host.signal });
    } catch (error) {
      settleError = error;
    }
  }
  const finalRow = currentRow(ctx, run);
  ctx.rows.save({
    ...finalRow,
    ...(settleError !== undefined && { fault: String(settleError) }),
    settled: true,
  });
  clearTimeout(ctx.timers.get(run));
  ctx.timers.delete(run);
}

export type { SettlementContext };
export { clusterContext, currentRow, isMultiCap, scheduleDeadline, settleRun };
