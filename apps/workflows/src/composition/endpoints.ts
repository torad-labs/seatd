import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  drainClusterFinalizers,
  fenceSupersededEpoch,
  pollClusterStreams,
} from "../run/cluster-lifecycle.service.ts";
import { clusterChecker, openClusterCapabilities } from "../run/cluster-runtime.service.ts";
import type { Live } from "../run/endpoint.adapter.ts";
import { programStatus } from "../run/program-status.policy.ts";
import { replay } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { admit } from "./endpoint-admission.ts";
import {
  applyRunInput,
  clusterContext,
  currentRow,
  isMultiCap,
  resetWorkspace,
  scheduleDeadline,
  settleRun,
  startLeaseRenewals,
} from "./endpoint-settlement.ts";
import { driveSingle, guardedJournal } from "./endpoint-single.ts";
import type { Command } from "./programs.ts";

const STREAM_POLL_INTERVAL_MS = 10;

interface Host {
  signal: AbortSignal;
  changed(run: string): void;
  failed(error: unknown): void;
}
interface Controller {
  submit(command: Command): Promise<unknown> | undefined;
  wake(id: string): void;
}
interface Context {
  store: WorkflowStore;
  rows: Endpoints;
  servicePool: ServicePool;
  renewals: Map<string, ReturnType<typeof setInterval>>;
  journal: ReturnType<typeof reactions>;
  root: string;
  host: Host;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
}

function hasManagedCapabilities(plan: Command["plan"]): boolean {
  return plan?.endpoint !== undefined || (plan?.caps !== undefined && plan.caps.length > 0);
}

async function waitClusterFrontier(ctx: Context, row: Lifetime, signal: AbortSignal): Promise<boolean> {
  const hasStreams = (row.plan.caps ?? []).some((cap) => cap.kind === "daemon-stream");
  const runDeadline = ctx.journal.read(row.run).cut.deadline;
  if (!hasStreams) {
    scheduleDeadline(ctx, row.run, runDeadline, (id) => wake(ctx, id));
    return false;
  }
  const stored = await pollClusterStreams(clusterContext(ctx, signal), row, ctx.journal);
  if (stored > 0) {
    ctx.host.changed(row.run);
    return true;
  }
  const nextPoll = Math.min(runDeadline, Date.now() + STREAM_POLL_INTERVAL_MS);
  scheduleDeadline(ctx, row.run, nextPoll, (id) => wake(ctx, id));
  return false;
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
  if ((cut.finalizers ?? []).some((entry) => entry.status === "draining")) {
    await drainClusterFinalizers(clusterCtx, activeRow, {
      journal: guardedJournal(ctx.journal, signal),
      primary,
    });
  }
  if (cut.phase === "closed" || cut.phase === "choosing") {
    return;
  }
  if (cut.phase === "waiting") {
    if (await waitClusterFrontier(ctx, activeRow, signal)) {
      return advanceCluster(ctx, currentRow(ctx, run), primary, signal);
    }
    return;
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
  return advanceCluster(ctx, updated, bound.primary, signal);
}

function outcome(ctx: Context, row: Lifetime): unknown {
  if (row.live) {
    const { cut } = ctx.journal.read(row.run);
    return { cut, ...(cut.mode && programStatus(cut)) };
  }
  return { cancelled: Boolean(row.cancelled), expired: !row.cancelled };
}

async function processLifetime(
  ctx: Context,
  row: Lifetime,
  signal: AbortSignal,
  options?: { readonly isBackground?: boolean },
): Promise<unknown> {
  const { run: id, key, plan, started } = row;
  const due = row.live ? ctx.journal.read(id).cut.deadline : started + plan.objective.timeoutMs;
  const deadline = due === Number.MAX_SAFE_INTEGER ? Date.now() + plan.objective.timeoutMs : due;
  scheduleDeadline(ctx, id, due, (runId) => wake(ctx, runId));
  if (!ctx.renewals.has(id)) {
    ctx.renewals.set(id, startLeaseRenewals(ctx, id, ctx.host.signal));
  }
  const singleCtx = {
    ...ctx,
    scheduleWake(runId: string, due: number): void {
      scheduleDeadline(ctx, runId, due, (target) => wake(ctx, target));
    },
  };
  try {
    if (isMultiCap(row)) {
      await driveCluster(ctx, row, signal);
    } else if (plan.endpoint) {
      await driveSingle(singleCtx, { run: id, key, endpoint: plan.endpoint, deadline }, { row, signal });
    } else {
      throw new Error("Missing endpoint declaration");
    }
  } catch (error) {
    if (!signal.aborted) {
      const latest = currentRow(ctx, id);
      ctx.rows.save({ ...latest, fault: String(error) });
      if (latest.live) {
        ctx.host.changed(id);
      }
      if (options?.isBackground !== true) {
        throw error;
      }
    }
  } finally {
    if (!ctx.host.signal.aborted) {
      await settleRun(ctx, row, deadline);
      const latest = currentRow(ctx, id);
      if (latest.settled) {
        clearInterval(ctx.renewals.get(id));
        ctx.renewals.delete(id);
      } else if (latest.live) {
        const { cut } = ctx.journal.read(id);
        if (cut.deadline === Number.MAX_SAFE_INTEGER && !plan.caps?.some((cap) => cap.kind === "daemon-stream")) {
          scheduleDeadline(ctx, id, cut.deadline, (runId) => wake(ctx, runId));
        }
      }
    }
  }
  return outcome(ctx, currentRow(ctx, id));
}

function resume(
  ctx: Context,
  row: Lifetime,
  options?: { readonly isBackground?: boolean },
): Promise<unknown> {
  const prior = ctx.active.get(row.run);
  if (prior) {
    return prior.result;
  }
  if (row.settled) {
    return Promise.resolve(outcome(ctx, row));
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.host.signal, stop.signal]);
  const result = processLifetime(ctx, row, signal, options).finally(() => ctx.active.delete(row.run));
  ctx.active.set(row.run, { stop, result });
  return result;
}

function wake(ctx: Context, id: string): void {
  if (id.startsWith("batch:") || id.startsWith("child:") || ctx.host.signal.aborted || ctx.active.has(id)) {
    return;
  }
  const row = ctx.rows.read(id);
  if (row && !row.settled) {
    void resume(ctx, row, { isBackground: true }).catch((error: unknown) => {
      if (!ctx.host.signal.aborted) {
        const latest = ctx.rows.read(id);
        if (latest !== undefined && !latest.settled) {
          ctx.rows.save({ ...latest, fault: String(error), settled: true });
        }
      }
    });
  }
}

async function cancel(ctx: Context, row: Lifetime): Promise<unknown> {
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
  if (action === "show") {
    if (!row.live) {
      return Promise.resolve({ endpoint: row });
    }
    const artifact = ctx.rows.broker.artifact(id) ?? ctx.rows.broker.boundArtifact(id);
    return Promise.resolve({
      endpoint: row,
      history: ctx.journal.history(id),
      ...ctx.journal.read(id),
      ...(row.plan.objective.mode && programStatus(ctx.journal.read(id).cut)),
      ...(artifact && { artifact }),
    });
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
  const ctx: Context = {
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
  for (const row of ctx.rows.pending()) {
    wake(ctx, row.run);
  }
  return { submit: (command: Command) => submit(ctx, command), wake: (id: string) => wake(ctx, id) };
}

export { endpoints };
