import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  drainClusterFinalizers,
  fenceSupersededEpoch,
  pollClusterStreams,
  retireClusterCapabilities,
} from "../run/cluster-lifecycle.service.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import { LEASE_RENEW_INTERVAL_MS, verifyAndRenewLease } from "../run/lease-fence.adapter.ts";
import { resetQuarantinedLease } from "../run/lease-reset.adapter.ts";
import type { ServicePool } from "../run/service-pool.service.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { guardedJournal, isReadyToRetire, settleSingle } from "./endpoint-single.ts";
import type { Command } from "./programs.ts";

const MAX_DELAY = 2_147_483_647;
const MIN_LEASE_TTL_MS = 1000;
const RESET_LEASE_TIMEOUT_MS = 10_000;

interface SettlementContext {
  readonly store: WorkflowStore;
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
  if (delay <= 0 || effective === Number.MAX_SAFE_INTEGER) {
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
  return cut.pendingDisposition !== undefined || cut.disposition === "failure";
}

function currentRow(ctx: SettlementContext, run: string): Lifetime {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  return row;
}

async function retireRun(ctx: SettlementContext, row: Lifetime, deadline: number): Promise<unknown> {
  const { signal } = ctx.host;
  const isClean = isCleanDisposition(ctx, row);
  if (!isMultiCap(row)) {
    return settleSingle(ctx, row, { deadline, signal, isClean });
  }
  const clusterCtx = clusterContext(ctx, signal);
  let finalizerError: unknown;
  if (row.live) {
    try {
      await drainClusterFinalizers(clusterCtx, row, {
        journal: guardedJournal(ctx.journal, signal),
        primary: row.live,
      });
    } catch (error) {
      finalizerError = error;
    }
  }
  signal.throwIfAborted();
  await retireClusterCapabilities(clusterCtx, row, { isClean: isClean && finalizerError === undefined });
  return finalizerError;
}

async function settleRun(ctx: SettlementContext, row: Lifetime, deadline: number): Promise<void> {
  const { run } = row;
  const latest = currentRow(ctx, run);
  if (latest.settled || !isReadyToRetire(ctx.journal, deadline, latest)) {
    return;
  }
  if (
    latest.fault !== undefined &&
    latest.live !== undefined &&
    ctx.journal.read(run).cut.phase !== "closed"
  ) {
    ctx.journal.capture(run, {
      input: { kind: "invalidate", reason: "cancelled", version: 1 },
      at: Date.now(),
    });
  }
  let cleanupError: unknown;
  try {
    cleanupError = await retireRun(ctx, latest, deadline);
  } catch (error) {
    cleanupError = error;
  }
  ctx.store.db.transaction(() => {
    const finalRow = currentRow(ctx, run);
    const fault = cleanupError === undefined ? finalRow.fault : String(cleanupError);
    if (finalRow.live) {
      const { revision } = ctx.journal.read(run);
      const result = fault === undefined ? "proven" : "failed";
      const settled = ctx.journal.commit(run, revision, {
        input: { kind: "settleCleanup", result },
        at: Date.now(),
      });
      if (!settled) {
        throw new Error("Endpoint changed during cleanup");
      }
    }
    ctx.rows.save({ ...finalRow, ...(fault !== undefined && { fault }), settled: true });
  }).immediate();
  clearTimeout(ctx.timers.get(run));
  ctx.timers.delete(run);
  ctx.host.changed(run);
  if (cleanupError !== undefined) {
    throw cleanupError;
  }
}

function startLeaseRenewals(
  ctx: SettlementContext,
  runId: string,
  signal: AbortSignal,
  onFault: () => void,
): ReturnType<typeof setInterval> {
  return setInterval(() => {
    if (signal.aborted) {
      return;
    }
    const latest = ctx.rows.read(runId);
    if (!latest || latest.settled || latest.cancelled) {
      return;
    }
    const cut = latest.live && ctx.journal.read(runId).cut;
    if (latest.fault !== undefined || cut?.phase === "closed") {
      return;
    }
    const due = cut?.deadline ?? latest.started + latest.plan.objective.timeoutMs;
    const deadline = Math.min(due, Date.now() + LEASE_RENEW_INTERVAL_MS);
    for (const lease of Object.values(latest.leaseBindings ?? {})) {
      void verifyAndRenewLease(ctx.root, lease, {
        ttlMs: Math.max(MIN_LEASE_TTL_MS, due - Date.now()),
        limit: { deadline, signal },
      }).catch((error: unknown) => {
        if (!signal.aborted) {
          const current = ctx.rows.read(runId);
          if (current !== undefined && !current.settled) {
            ctx.rows.save({ ...current, fault: String(error) });
            onFault();
          }
        }
      });
    }
  }, LEASE_RENEW_INTERVAL_MS);
}

async function resetWorkspace(
  ctx: SettlementContext,
  workspace: string,
): Promise<{ readonly workspace: string; readonly environmentId: string; readonly isCleared: boolean }> {
  const target = canonicalWorkspace(workspace);
  const leaseCleared = await resetQuarantinedLease(ctx.root, target.environmentId, {
    deadline: Date.now() + RESET_LEASE_TIMEOUT_MS,
    signal: ctx.host.signal,
  });
  const lockCleared = ctx.rows.resetWorkspaceLock(target.environmentId);
  return {
    workspace: target.workspacePath,
    environmentId: target.environmentId,
    isCleared: lockCleared || leaseCleared,
  };
}

function applyRunInput(ctx: SettlementContext, row: Lifetime, command: Command): Lifetime {
  const { id, action } = command;
  if (command.observation) {
    ctx.journal.capture(id, { input: { kind: "observe", fact: command.observation }, at: Date.now() });
  }
  if (action === "awakeable" && command.awakeable !== undefined) {
    const token = command.awakeable.callbackToken ?? command.awakeable.awakeableId;
    const { revision } = ctx.journal.read(id);
    ctx.journal.commit(id, revision, {
      input: { kind: "awake", token, payload: command.awakeable.payload },
      at: Date.now(),
    });
    ctx.host.changed(id);
    return row;
  }
  if (action === "keyed" && command.keyed !== undefined) {
    const { revision } = ctx.journal.read(id);
    ctx.journal.commit(id, revision, {
      input: {
        kind: "keyed",
        scope: command.keyed.scope,
        key: command.keyed.key,
        event: command.keyed.event,
        payload: command.keyed.payload,
      },
      at: Date.now(),
    });
    const { cut } = ctx.journal.read(id);
    const fenced = fenceSupersededEpoch(ctx.rows.broker, row, cut);
    let updated = row;
    if (fenced.epoch !== (row.activeEpoch ?? 1)) {
      updated = { ...row, activeEpoch: fenced.epoch, ...(fenced.capLives && { capLives: fenced.capLives }) };
      ctx.rows.save(updated);
    }
    ctx.host.changed(id);
    return updated;
  }
  return row;
}

const STREAM_POLL_INTERVAL_MS = 10;
async function waitClusterFrontier(
  ctx: SettlementContext,
  row: Lifetime,
  { signal, wake }: { signal: AbortSignal; wake(id: string): void },
): Promise<boolean> {
  const hasStreams = (row.plan.caps ?? []).some((cap) => cap.kind === "daemon-stream");
  const runDeadline = ctx.journal.read(row.run).cut.deadline;
  if (!hasStreams) {
    scheduleDeadline(ctx, row.run, runDeadline, wake);
    return false;
  }
  const stored = await pollClusterStreams(clusterContext(ctx, signal), row, ctx.journal);
  if (stored > 0) {
    ctx.host.changed(row.run);
    return true;
  }
  const nextPoll = Math.min(runDeadline, Date.now() + STREAM_POLL_INTERVAL_MS);
  scheduleDeadline(ctx, row.run, nextPoll, wake);
  return false;
}

export type { SettlementContext };
export {
  applyRunInput,
  clusterContext,
  currentRow,
  isMultiCap,
  resetWorkspace,
  scheduleDeadline,
  settleRun,
  startLeaseRenewals,
  waitClusterFrontier,
};
