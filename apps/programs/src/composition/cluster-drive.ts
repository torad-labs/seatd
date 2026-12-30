import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { drainClusterFinalizers, fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import { clusterChecker, openClusterCapabilities } from "../run/cluster-runtime.service.ts";
import { sleepUntilOrAbort } from "../run/endpoint-wait.adapter.ts";
import { nextEvidence } from "../run/evidence.policy.ts";
import type { Live } from "../run/lifetime.types.ts";
import type { Cut } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { clusterContext } from "./displaced-requests.ts";
import { callerTurn } from "./managed-caller.ts";
import type { ContinueRun } from "./run-host.types.ts";
import { currentRow, type SettlementContext, waitClusterFrontier } from "./run-settlement.ts";
import { guardedJournal } from "./run-single.ts";

interface Context extends SettlementContext {
  continuation: Promise<ContinueRun>;
  openings: Map<string, PromiseWithResolvers<void>>;
  wake(id: string): void;
}
async function advanceCluster(
  ctx: Context,
  row: Lifetime,
  primary: Live,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const { run } = row;
  ctx.host.changed(run);
  const { cut } = ctx.journal.read(run);
  const clusterCtx = clusterContext(ctx, signal);
  const activeRow = await drainEpoch(ctx, row, { cut, signal, primary });
  if (cut.phase === "closed" || cut.phase === "choosing" || callerTurn(row.plan, cut)) {
    return;
  }
  if (cut.phase === "waiting") {
    if (consumeReady(ctx, run, signal)) {
      return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
    }
    if (await waitClusterFrontier(ctx, activeRow, { signal, wake: (id: string) => ctx.wake(id) })) {
      return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
    }
    return;
  }
  if (cut.request?.attachment && (cut.phase === "committed" || cut.phase === "sent")) {
    const continuation = await ctx.continuation;
    signal.throwIfAborted();
    await continuation(cut.request);
    if (ctx.journal.read(run).cut.phase === "sent") {
      return;
    }
    return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
  }
  const checker = clusterChecker(clusterCtx, activeRow, primary, { deadlineOverride: cut.deadline });
  await progress(guardedJournal(ctx.journal, signal), run, {
    checker,
    now: Date.now,
    evidence: guardedJournal(ctx.journal, ctx.host.signal),
    waitUntil: (targetMs: number): Promise<void> =>
      sleepUntilOrAbort(Math.min(targetMs, cut.deadline), signal),
  });
  return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
}

async function drainEpoch(
  ctx: Context,
  row: Lifetime,
  { cut, signal, primary }: { cut: Cut; signal: AbortSignal; primary: Live },
): Promise<Lifetime> {
  const clusterCtx = clusterContext(ctx, signal);
  const activeRow = fenceSupersededEpoch(ctx.rows, row, cut);
  if (cut.phase !== "closed" && (cut.finalizers ?? []).some((entry) => entry.status === "draining")) {
    await drainClusterFinalizers(clusterCtx, activeRow, {
      journal: guardedJournal(ctx.journal, signal),
      primary,
    });
  }
  return activeRow;
}

async function driveCluster(ctx: Context, row: Lifetime, signal: AbortSignal): Promise<void> {
  if (row.cancelled) {
    return;
  }
  if (row.live && row.capLives !== undefined) {
    return advanceCluster(ctx, row, row.live, signal);
  }
  if (Date.now() >= row.started + row.plan.objective.timeoutMs) {
    return;
  }
  const bound = await openClusterCapabilities(clusterContext(ctx, signal), row);
  signal.throwIfAborted();
  const updated = ctx.rows.bindCluster(row, bound, ctx.journal);
  ctx.openings.get(row.run)?.resolve();
  return advanceCluster(ctx, updated, bound.primary, signal);
}

function consumeReady(ctx: Context, run: string, signal: AbortSignal): boolean {
  signal.throwIfAborted();
  const { cut, revision } = ctx.journal.read(run);
  if (cut.phase !== "waiting") {
    return true;
  }
  const at = Date.now();
  if (at >= cut.deadline) {
    ctx.journal.commit(run, revision, { input: { kind: "expire" }, at });
    return true;
  }
  if (cut.frontier && nextEvidence(cut.frontier)) {
    ctx.journal.commit(run, revision, { input: { kind: "reduce" }, at });
    return true;
  }
  return false;
}

export { driveCluster };
