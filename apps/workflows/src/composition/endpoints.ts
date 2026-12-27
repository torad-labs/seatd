import { launchTerminal } from "./command-launch.ts";
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { drainClusterFinalizers, fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import { clusterChecker, openClusterCapabilities } from "../run/cluster-runtime.service.ts";
import type { Live } from "../run/endpoint.adapter.ts";
import { recoverLeases } from "../run/lease-recovery.adapter.ts";
import { replay } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { outcome, showEndpoint } from "./causal-inspection.ts";
import { admit } from "./endpoint-admission.ts";
import type { ContinueRun, Controller, Host } from "./endpoint-host.types.ts";
import {
  applyRunInput,
  clusterContext,
  currentRow,
  isMultiCap,
  resetWorkspace,
  type SettlementContext,
  scheduleDeadline,
  settleRun,
  startLeaseRenewals,
  waitClusterFrontier,
} from "./endpoint-settlement.ts";
import { driveSingle, guardedJournal } from "./endpoint-single.ts";
import type { Command } from "./programs.ts";

interface Context extends SettlementContext {
  continuation: Promise<ContinueRun>;
  openings: Map<string, PromiseWithResolvers<void>>;
  store: WorkflowStore;
  renewals: Map<string, ReturnType<typeof setInterval>>;
  host: Host;
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
}

function isRecoverablePause(ctx: Context, id: string): boolean {
  const { phase } = ctx.journal.read(id).cut;
  return phase === "waiting" || phase === "choosing";
}

function hasManagedCapabilities(plan: Command["plan"]): boolean {
  return plan?.endpoint !== undefined || (plan?.caps !== undefined && plan.caps.length > 0);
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
  const fenced = fenceSupersededEpoch(ctx.rows.broker, row, cut);
  let activeRow = row;
  if (fenced.epoch !== (row.activeEpoch ?? 1)) {
    activeRow = { ...row, activeEpoch: fenced.epoch, ...(fenced.capLives && { capLives: fenced.capLives }) };
    ctx.rows.save(activeRow);
  }
  if (cut.phase !== "closed" && (cut.finalizers ?? []).some((entry) => entry.status === "draining")) {
    await drainClusterFinalizers(clusterCtx, activeRow, {
      journal: guardedJournal(ctx.journal, signal),
      primary,
    });
  }
  if (cut.phase === "closed" || cut.phase === "choosing") {
    return;
  }
  if (cut.phase === "waiting") {
    if (await waitClusterFrontier(ctx, activeRow, { signal, wake: (id: string) => wake(ctx, id) })) {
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
  await progress(guardedJournal(ctx.journal, signal), run, { checker, now: Date.now });
  return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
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

async function finishLifetime(ctx: Context, row: Lifetime, deadline: number): Promise<void> {
  if (ctx.host.signal.aborted) {
    return;
  }
  const { run: id, plan } = row;
  try {
    await settleRun(ctx, row, deadline);
  } finally {
    if (ctx.rows.read(id)?.settled) {
      clearInterval(ctx.renewals.get(id));
      ctx.renewals.delete(id);
    }
  }
  const latest = currentRow(ctx, id);
  if (!latest.settled && latest.live) {
    const { cut } = ctx.journal.read(id);
    if (cut.deadline === Number.MAX_SAFE_INTEGER && !plan.caps?.some((cap) => cap.kind === "daemon-stream")) {
      scheduleDeadline(ctx, id, cut.deadline, (runId) => wake(ctx, runId));
    }
  }
}

function recordFailure(
  ctx: Context,
  id: string,
  options: { readonly error: unknown; readonly isBackground: boolean },
): void {
  const { error, isBackground } = options;
  const latest = currentRow(ctx, id);
  ctx.rows.save({ ...latest, fault: String(error) });
  if (latest.live) {
    ctx.host.changed(id);
  }
  if (!isBackground) {
    throw error;
  }
}

async function processLifetime(
  ctx: Context,
  row: Lifetime,
  options: { readonly signal: AbortSignal; readonly isBackground: boolean },
): Promise<unknown> {
  const { signal, isBackground } = options;
  const { run: id, key, plan, started } = row;
  const due = (row.live && ctx.journal.read(id).cut.deadline) ?? started + plan.objective.timeoutMs;
  let deadline = due;
  if (due === Number.MAX_SAFE_INTEGER) {
    deadline = Date.now() + plan.objective.timeoutMs;
  }
  scheduleDeadline(ctx, id, due, (runId) => wake(ctx, runId));
  if (!ctx.renewals.has(id)) {
    ctx.renewals.set(id, startLeaseRenewals(ctx, id, ctx.host.signal, () => {
      const active = ctx.active.get(id);
      if (active) {
        active.stop.abort();
      } else {
        wake(ctx, id);
      }
    }));
  }
  const singleCtx = {
    ...ctx,
    scheduleWake(runId: string, when: number): void {
      scheduleDeadline(ctx, runId, when, (target) => wake(ctx, target));
    },
  };
  try {
    if (row.fault !== undefined || (row.live && ctx.journal.read(id).cut.phase === "closed")) {
      // The finally block owns retirement even after a restart.
    } else if (isMultiCap(row)) {
      let bound = row;
      if (isBackground && row.leaseBindings && row.live && !row.cancelled) {
        const recovered = await recoverLeases(row, { root: ctx.root, limit: { signal, deadline } });
        signal.throwIfAborted();
        bound = { ...currentRow(ctx, id), leaseBindings: recovered.leaseBindings ?? {} };
        ctx.rows.save(bound);
      }
      await driveCluster(ctx, bound, signal);
    } else if (plan.endpoint) {
      await driveSingle(singleCtx, { run: id, key, endpoint: plan.endpoint, deadline }, { row, signal });
    } else {
      throw new Error("Missing endpoint declaration");
    }
  } catch (error) {
    if (!signal.aborted) {
      recordFailure(ctx, id, { error, isBackground });
    }
  } finally {
    await finishLifetime(ctx, row, deadline);
  }
  return outcome(ctx, currentRow(ctx, id));
}

function resume(ctx: Context, row: Lifetime, isBackground = false): Promise<unknown> {
  const prior = ctx.active.get(row.run);
  if (prior) {
    return prior.result;
  }
  if (row.settled) {
    return Promise.resolve(outcome(ctx, row));
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.host.signal, stop.signal]);
  const result = processLifetime(ctx, row, { signal, isBackground }).finally(() =>
    ctx.active.delete(row.run),
  );
  ctx.active.set(row.run, { stop, result });
  return result;
}

function wake(ctx: Context, id: string): void {
  if (id.startsWith("batch:") || id.startsWith("child:") || ctx.host.signal.aborted || ctx.active.has(id)) {
    return;
  }
  const row = ctx.rows.read(id);
  if (row && !row.settled) {
    void resume(ctx, row, true).catch((error: unknown) => {
      if (!ctx.host.signal.aborted) {
        const latest = ctx.rows.read(id);
        if (latest !== undefined && !latest.settled) {
          ctx.rows.save({ ...latest, fault: String(error) });
        }
      }
    });
  }
}

async function cancel(ctx: Context, row: Lifetime): Promise<unknown> {
  if (row.cancelled || (row.live && ctx.journal.read(row.run).cut.phase === "closed")) {
    return resume(ctx, row);
  }
  const cancelled = ctx.rows.cancel(row, ctx.journal);
  ctx.active.get(row.run)?.stop.abort();
  const result = await resume(ctx, cancelled);
  const latest = currentRow(ctx, row.run);
  if (!latest.settled) {
    return resume(ctx, latest);
  }
  return result;
}

function submit(ctx: Context, command: Command): Promise<unknown> | undefined {
  ctx.host.signal.throwIfAborted();
  const { id, action } = command;
  if (action === "resetWorkspace" && command.workspace !== undefined) {
    return resetWorkspace(ctx, command.workspace);
  }
  let row = ctx.rows.read(id);
  if (!(row || hasManagedCapabilities(command.plan))) {
    return;
  }
  if (command.receipt) {
    throw new Error("Only the bound endpoint can supply application evidence");
  }
  if (action === "run") {
    row = admit(ctx, command, row);
  }
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  if (action === "run" && row.terminalSeat) {
    const commandRow = row;
    return launchTerminal(ctx, row, () => resume(ctx, commandRow));
  }
  if (action === "show") {
    return Promise.resolve(showEndpoint(ctx, row));
  }
  if (action === "replay") {
    return Promise.resolve(replay(ctx.journal.history(id)));
  }
  if (action === "cancel" && !row.settled) {
    return cancel(ctx, row);
  }
  return resume(ctx, applyRunInput(ctx, row, command));
}

function endpoints(store: WorkflowStore, root: string, host: Host): Controller {
  host.signal.throwIfAborted();
  const rows = new Endpoints(store);
  const binding = Promise.withResolvers<ContinueRun>();
  const ctx: Context = {
    continuation: binding.promise,
    openings: new Map(),
    store,
    root,
    host,
    rows,
    servicePool: new ServicePool(rows),
    journal: reactions(store),
    active: new Map(),
    timers: new Map(),
    renewals: new Map(),
  };
  host.signal.addEventListener("abort", () => {
    for (const timer of ctx.timers.values()) {
      clearTimeout(timer);
    }
    ctx.timers.clear();
    for (const timer of ctx.renewals.values()) {
      clearInterval(timer);
    }
    ctx.renewals.clear();
  });
  const restoring = new Map<string, Promise<unknown>>();
  for (const row of ctx.rows.pending()) {
    wake(ctx, row.run);
    const starting = ctx.active.get(row.run);
    if (starting && row.leaseBindings && row.live && isRecoverablePause(ctx, row.run)) {
      const clear = (): void => {
        restoring.delete(row.run);
      };
      restoring.set(row.run, starting.result);
      void starting.result.then(clear, clear);
    }
  }
  return {
    bindAttachments: binding.resolve,
    submit(command: Command): Promise<unknown> | undefined {
      const ready = restoring.get(command.id);
      if (ready !== undefined) {
        return ready.then(() => submit(ctx, command));
      }
      return submit(ctx, command);
    },
    wake: (id: string) => wake(ctx, id),
  };
}

export { endpoints };
