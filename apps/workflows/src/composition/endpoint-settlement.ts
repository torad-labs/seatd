import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  cleanupBudgetFor,
  drainClusterFinalizers,
  fenceSupersededEpoch,
  pollClusterStreams,
  retireClusterCapabilities,
} from "../run/cluster-lifecycle.service.ts";
import { clusterChecker } from "../run/cluster-runtime.service.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { LEASE_RENEW_INTERVAL_MS, verifyAndRenewLease } from "../run/lease-fence.adapter.ts";
import type { ServicePool } from "../run/service-pool.service.ts";
import { checkerForSingle, guardedJournal, isReadyToRetire, settleSingle } from "./endpoint-single.ts";
import type { Command } from "./programs.ts";

const MAX_DELAY = 2_147_483_647;
const MIN_LEASE_TTL_MS = 1000;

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
  return cut.pendingDisposition !== undefined || cut.disposition === "failure" ||
    (cut.invalidated !== undefined && cut.invalidated !== "cancelled" &&
      cut.finalizers?.some((entry) => entry.status === "draining" || entry.status === "drained") === true);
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

// An invalidation can abort the reader after the endpoint applied the request.
// Consult the original outbox before retiring it, including on writer recovery.
async function reconcileInvalidation(ctx: SettlementContext, row: Lifetime): Promise<void> {
  const { live, run, plan, key } = row;
  if (!live || row.cancelled || row.fault !== undefined) {
    return;
  }
  const { cut } = ctx.journal.read(run);
  if (!cut.invalidated || !cut.request || cut.request.attachment) {
    return;
  }
  const { entries } = ctx.journal.history(run);
  const dispatch = entries[cut.cause - 1];
  if (dispatch?.input.kind !== "dispatch" ||
      entries.some(({ input }) => input.kind === "lateReceipt" && input.dispatch === cut.cause)) {
    return;
  }
  const { signal } = ctx.host;
  const deadline = Date.now() + (plan.endpoint?.cleanupMs ?? cleanupBudgetFor(row));
  const checker = plan.endpoint
    ? await checkerForSingle(ctx, { run, key, endpoint: plan.endpoint, deadline }, live, signal)
    : clusterChecker(clusterContext(ctx, signal), row, live, { deadlineOverride: deadline });
  const receipt = await checker.lookup(cut.request);
  signal.throwIfAborted();
  if (!receipt) {
    throw new Error("Missing application evidence for invalidated dispatch");
  }
  const { revision } = ctx.journal.read(run);
  if (!ctx.journal.commit(run, revision, {
    input: { kind: "lateReceipt", dispatch: dispatch.seq, receipt },
    at: Date.now(),
  })) {
    throw new Error("Lost invalidated dispatch receipt");
  }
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
  try {
    await reconcileInvalidation(ctx, latest);
  } catch (error) {
    const current = currentRow(ctx, run);
    ctx.rows.save({ ...current, fault: String(error) });
  }
  let cleanupError: unknown;
  let isRetired = false;
  try {
    cleanupError = await retireRun(ctx, currentRow(ctx, run), deadline);
    isRetired = true;
  } catch (error) {
    cleanupError = error;
  }
  if (cleanupError !== undefined && latest.cancelled && latest.run.startsWith("batch:")) {
    throw cleanupError;
  }
  ctx.store.db
    .transaction(() => {
      const finalRow = currentRow(ctx, run);
      let { fault } = finalRow;
      if (cleanupError !== undefined) {
        fault = String(cleanupError);
      }
      if (finalRow.live) {
        const { revision } = ctx.journal.read(run);
        let result: "proven" | "failed" = "proven";
        if (fault !== undefined) {
          result = "failed";
        }
        const settled = ctx.journal.commit(run, revision, {
          input: { kind: "settleCleanup", result },
          at: Date.now(),
        });
        if (!settled) {
          throw new Error("Endpoint changed during cleanup");
        }
      }
      ctx.rows.save({ ...finalRow, ...(fault !== undefined && { fault }), isRetired, settled: true });
    })
    .immediate();
  clearTimeout(ctx.timers.get(run));
  ctx.timers.delete(run);
  ctx.host.changed(run);
  // An attachment reports its durable failed cleanup to its own continuation.
  if (cleanupError !== undefined && !run.startsWith("child:")) {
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
        ttlMs: Math.max(MIN_LEASE_TTL_MS, due - Date.now() + cleanupBudgetFor(latest)),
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

type Observing = SettlementContext & { active: ReadonlyMap<string, { stop: AbortController }> };
// A replacement must win the journal fence before interrupting its own outstanding delivery.
// The batch client owns the run, not its provider or any other ticket.
function captureObservation(ctx: Observing, id: string, fact: Observation): void {
  ctx.journal.capture(id, { input: { kind: "observe", fact }, at: Date.now() });
  if (ctx.journal.read(id).cut.invalidated !== undefined) {
    ctx.active.get(id)?.stop.abort();
  }
}

function applyRunInput(ctx: SettlementContext, row: Lifetime, command: Command): Lifetime {
  const { id, action } = command;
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
  captureObservation,
  clusterContext,
  currentRow,
  isMultiCap,
  scheduleDeadline,
  settleRun,
  startLeaseRenewals,
  waitClusterFrontier,
};
