import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { drainClusterFinalizers, fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import { invokePolicyCapability } from "../run/cluster-policy.service.ts";
import { clusterChecker, openClusterCapabilities } from "../run/cluster-runtime.service.ts";
import { sleepUntilOrAbort } from "../run/endpoint-wait.adapter.ts";
import { nextEvidence } from "../run/evidence.policy.ts";
import type { Live } from "../run/lifetime.types.ts";
import type { Cut, Receipt, Request } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { hasExpiredWait } from "../run/stream-delivery.policy.ts";
import { clusterContext } from "./displaced-requests.ts";
import { callerTurn } from "./managed-caller.ts";
import { type PolicyInvokeOptions, stepActivePolicies } from "./policy-runner.ts";
import type { ContinueRun } from "./run-host.types.ts";
import { currentRow, type SettlementContext, waitClusterFrontier } from "./run-settlement.ts";
import { guardedJournal } from "./run-single.ts";
import { withBackgroundStreamCapture } from "./stream-driver.ts";

interface Context extends SettlementContext {
  continuation: Promise<ContinueRun>;
  openings: Map<string, PromiseWithResolvers<void>>;
  wake(id: string): void;
}

function policyInvokeForCluster(
  ctx: Context,
  activeRow: Lifetime,
  options: { readonly cut: Cut; readonly signal: AbortSignal },
): PolicyInvokeOptions {
  const clusterCtx = clusterContext(ctx, options.signal);
  return {
    deadline: options.cut.deadline,
    signal: options.signal,
    invokeCapability: (request: Request, deadline: number): Promise<Receipt | undefined> =>
      invokePolicyCapability(clusterCtx, activeRow, { request, deadlineOverride: deadline }),
  };
}

async function waitClusterWaitingPhase(
  ctx: Context,
  activeRow: Lifetime,
  signal: AbortSignal,
): Promise<boolean> {
  const { run } = activeRow;
  const snapshot = ctx.journal.read(run);
  if (consumeReady(ctx, run, signal, snapshot)) {
    return true;
  }
  const { cut } = snapshot;
  const hasStreams = (activeRow.plan.caps ?? []).some((cap) => cap.kind === "daemon-stream");
  if (!hasStreams && cut.timer?.status === "pending") {
    await sleepUntilOrAbort(Math.min(cut.timer.deadline, cut.deadline), signal);
    // The wake may belong to a previous timer. Only the current cut can expire.
    return waitClusterWaitingPhase(ctx, activeRow, signal);
  }
  return await waitClusterFrontier(ctx, activeRow, { signal, wake: (id: string): void => ctx.wake(id) });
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
  const activeRow = await drainEpoch(ctx, row, { cut, signal, primary });
  const invoke = policyInvokeForCluster(ctx, activeRow, { cut, signal });
  const didStepPolicy = await stepActivePolicies(ctx.policyRunner, run, {
    cut,
    invoke,
    onCommitted: (id: string): void => ctx.host.changed(id),
  });
  if (didStepPolicy) {
    return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
  }
  if (cut.phase === "choosing" || cut.phase === "closed" || callerTurn(row.plan, cut)) {
    return;
  }
  if (cut.phase === "waiting") {
    if (await waitClusterWaitingPhase(ctx, activeRow, signal)) {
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
  const clusterCtx = clusterContext(ctx, signal);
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
    const { live } = row;
    return await withBackgroundStreamCapture(clusterContext(ctx, signal), row, {
      journal: ctx.journal,
      run: () => advanceCluster(ctx, row, live, signal),
    });
  }
  if (Date.now() >= row.started + row.plan.objective.timeoutMs) {
    return;
  }
  const bound = await openClusterCapabilities(clusterContext(ctx, signal), row);
  signal.throwIfAborted();
  const updated = ctx.rows.bindCluster(row, bound, ctx.journal);
  ctx.openings.get(row.run)?.resolve();
  return await withBackgroundStreamCapture(clusterContext(ctx, signal), updated, {
    journal: ctx.journal,
    run: () => advanceCluster(ctx, updated, bound.primary, signal),
  });
}

function consumeReady(
  ctx: Context,
  run: string,
  signal: AbortSignal,
  { cut, revision }: { cut: Cut; revision: number },
): boolean {
  signal.throwIfAborted();
  if (cut.phase !== "waiting") {
    return true;
  }
  const at = Date.now();
  if (hasExpiredWait(cut, at)) {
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
