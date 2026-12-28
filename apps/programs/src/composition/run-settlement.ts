import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  cleanupBudgetFor,
  drainClusterFinalizers,
  fenceSupersededEpoch,
  retireClusterCapabilities,
} from "../run/cluster-lifecycle.service.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import { pollClusterStreams } from "../run/cluster-streams.service.ts";
import { exitedTerminals, terminalRecovery } from "../run/finalizer-terminal.service.ts";
import { canPreserveFinishedResult } from "../run/late-cleanup.policy.ts";
import { recoverLeases } from "../run/lease-recovery.adapter.ts";
import type { Cut } from "../run/reactions.types.ts";
import type { ServicePool } from "../run/service-pool.service.ts";
import { releaseDaemonStreams } from "../run/stream-observer.adapter.ts";
import { reconcileDisplaced } from "./displaced-requests.ts";
import type { Command } from "./program-router.ts";
import { guardedJournal, isReadyToRetire, settleSingle } from "./run-single.ts";
import { scheduleDeadline } from "./run-timers.ts";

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

function isCleanDisposition(ctx: SettlementContext, row: Lifetime): boolean {
  if (row.fault !== undefined || row.cancelled === true || !row.live) {
    return false;
  }
  const { cut } = ctx.journal.read(row.run);
  return (
    cut.pendingDisposition !== undefined ||
    cut.disposition === "failure" ||
    (cut.invalidated !== undefined &&
      cut.invalidated !== "cancelled" &&
      cut.finalizers?.some((entry) => entry.status === "draining" || entry.status === "drained") === true)
  );
}

function currentRow(ctx: SettlementContext, run: string): Lifetime {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  return row;
}

async function recoverDrainingLeases(
  ctx: SettlementContext,
  row: Lifetime,
  options: { isRestoring: boolean; cut: Cut | undefined; signal: AbortSignal },
): Promise<void> {
  const { isRestoring, cut, signal } = options;
  if (isRestoring && row.leaseBindings && row.fault === undefined && cut?.cleanup === "pending") {
    const limit = { signal, deadline: Date.now() + cleanupBudgetFor(row) };
    // Release follows the last receipt, even when the stack started empty.
    const isRetiring = !cut.finalizers?.some((entry) => entry.status === "draining");
    const recovered = await recoverLeases(row, {
      root: ctx.root,
      limit,
      isRetiring,
      terminalReads: terminalRecovery(row, cut),
    });
    signal.throwIfAborted();
    ctx.rows.save({ ...currentRow(ctx, row.run), leaseBindings: recovered.leaseBindings ?? {} });
  }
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
  let exited: ReadonlySet<string> = new Set<string>();
  if (row.live) {
    exited = exitedTerminals(row, ctx.journal.read(row.run).cut);
  }
  await retireClusterCapabilities({ ...clusterCtx, exited }, row, {
    isClean: isClean && finalizerError === undefined,
  });
  return finalizerError;
}

async function attemptRunRetirement(
  ctx: SettlementContext,
  run: string,
  options: { readonly latest: Lifetime; readonly deadline: number },
): Promise<{ readonly isRetired: boolean; readonly cleanupError: unknown }> {
  const beforeRetire = currentRow(ctx, run);
  const isClosedBeforeRetire =
    beforeRetire.fault === undefined &&
    beforeRetire.cancelled !== true &&
    beforeRetire.live !== undefined &&
    ctx.journal.read(run).cut.phase === "closed";
  try {
    const cleanupError = await retireRun(ctx, beforeRetire, options.deadline);
    return { isRetired: true, cleanupError };
  } catch (error) {
    // Before admission there is no journal or application to quarantine.
    // Keep the reservation withdrawing until its release is acknowledged.
    if (!options.latest.live && options.latest.cancelled && run.startsWith("batch:")) {
      throw error;
    }
    const afterRetire = currentRow(ctx, run);
    let afterCut: Cut | undefined;
    if (afterRetire.live !== undefined) {
      ({ cut: afterCut } = ctx.journal.read(run));
    }
    if (canPreserveFinishedResult(afterRetire, afterCut, { isClosedBeforeRetire, error })) {
      return { isRetired: true, cleanupError: undefined };
    }
    return { isRetired: false, cleanupError: error };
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
    await reconcileDisplaced(ctx, latest);
  } catch (error) {
    const current = currentRow(ctx, run);
    ctx.rows.save({ ...current, fault: current.fault ?? String(error) });
  }
  const { cleanupError, isRetired } = await attemptRunRetirement(ctx, run, { latest, deadline });
  persistSettlement(ctx, run, isRetired, cleanupError);
  releaseDaemonStreams(ctx.rows, run);
  clearTimeout(ctx.timers.get(run));
  ctx.timers.delete(run);
  if (latest.live) {
    ctx.host.changed(run);
  }
  // An attachment reports its durable failed cleanup to its own continuation.
  if (cleanupError !== undefined && !run.startsWith("child:") && !run.startsWith("batch:")) {
    throw cleanupError;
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
        ...(command.keyed.eventId !== undefined && { eventId: command.keyed.eventId }),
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

function persistSettlement(
  ctx: SettlementContext,
  run: string,
  isRetired: boolean,
  cleanupError: unknown,
): void {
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
}

export type { SettlementContext };
export {
  applyRunInput,
  clusterContext,
  currentRow,
  isMultiCap,
  recoverDrainingLeases,
  settleRun,
  waitClusterFrontier,
};
