import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  drainClusterFinalizers,
  fenceSupersededEpoch,
  pollClusterStreams,
  retireClusterCapabilities,
} from "../run/cluster-lifecycle.service.ts";
import {
  type ClusterRuntimeContext,
  clusterChecker,
  openClusterCapabilities,
} from "../run/cluster-runtime.service.ts";
import type { Live } from "../run/endpoint.adapter.ts";
import { replay } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { admit } from "./endpoint-admission.ts";
import { driveSingle, guardedJournal, isReadyToRetire, settleSingle } from "./endpoint-single.ts";
import type { Command } from "./programs.ts";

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
  journal: ReturnType<typeof reactions>;
  root: string;
  host: Host;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
}

const MAX_DELAY = 2_147_483_647;

function hasManagedCapabilities(plan: Command["plan"]): boolean {
  return plan?.endpoint !== undefined || (plan?.caps !== undefined && plan.caps.length > 0);
}
function isMultiCap(row: Lifetime): boolean {
  return row.plan.caps !== undefined && row.plan.caps.length > 0;
}
function clusterContext(ctx: Context, signal: AbortSignal): ClusterRuntimeContext {
  return { root: ctx.root, rows: ctx.rows, broker: ctx.rows.broker, servicePool: ctx.servicePool, signal };
}

function scheduleDeadline(ctx: Context, run: string, deadline: number): void {
  const delay = deadline - Date.now();
  if (run.startsWith("batch:") || run.startsWith("child:") || delay <= 0 || ctx.timers.has(run)) {
    return;
  }
  const timer = setTimeout(
    () => {
      ctx.timers.delete(run);
      wake(ctx, run);
    },
    Math.min(MAX_DELAY, delay),
  );
  ctx.timers.set(run, timer);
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
  if (cut.phase === "closed" || cut.phase === "waiting" || cut.phase === "choosing") {
    return;
  }
  await pollClusterStreams(clusterCtx, activeRow);
  const checker = clusterChecker(clusterCtx, activeRow, primary);
  await progress(guardedJournal(ctx.journal, signal), run, { checker, now: Date.now });
  return advanceCluster(ctx, current(ctx, run), primary, signal);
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

function current(ctx: Context, run: string): Lifetime {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  return row;
}

async function settleRun(ctx: Context, row: Lifetime, deadline: number): Promise<void> {
  const { run } = row;
  const latest = current(ctx, run);
  if (!isReadyToRetire(ctx.journal, deadline, latest)) {
    return;
  }
  try {
    if (isMultiCap(latest)) {
      const clusterCtx = clusterContext(ctx, ctx.host.signal);
      if (latest.live) {
        await drainClusterFinalizers(clusterCtx, latest, {
          journal: guardedJournal(ctx.journal, ctx.host.signal),
          primary: latest.live,
        });
      }
      await retireClusterCapabilities(clusterCtx, latest, {
        isClean: latest.fault === undefined && latest.cancelled !== true,
      });
    } else {
      await settleSingle(ctx, row, { deadline, signal: ctx.host.signal });
    }
  } catch (error) {
    ctx.rows.save({ ...current(ctx, run), fault: String(error) });
    throw error;
  }
  ctx.rows.save({ ...current(ctx, run), settled: true });
  clearTimeout(ctx.timers.get(run));
  ctx.timers.delete(run);
}

function outcome(ctx: Context, row: Lifetime): unknown {
  if (row.live) {
    return { cut: ctx.journal.read(row.run).cut };
  }
  return { cancelled: Boolean(row.cancelled), expired: !row.cancelled };
}

async function processLifetime(ctx: Context, row: Lifetime, signal: AbortSignal): Promise<unknown> {
  const { run: id, key, plan, started } = row;
  const deadline = started + plan.objective.timeoutMs;
  scheduleDeadline(ctx, id, deadline);
  try {
    if (isMultiCap(row)) {
      await driveCluster(ctx, row, signal);
    } else if (plan.endpoint) {
      await driveSingle(ctx, { run: id, key, endpoint: plan.endpoint, deadline }, { row, signal });
    } else {
      throw new Error("Missing endpoint declaration");
    }
  } catch (error) {
    if (!signal.aborted) {
      const latest = current(ctx, id);
      ctx.rows.save({ ...latest, fault: String(error) });
      if (latest.live) {
        ctx.host.changed(id);
      }
      throw error;
    }
  } finally {
    if (!ctx.host.signal.aborted) {
      await settleRun(ctx, row, deadline);
    }
  }
  return outcome(ctx, current(ctx, id));
}

function resume(ctx: Context, row: Lifetime): Promise<unknown> {
  const prior = ctx.active.get(row.run);
  if (prior) {
    return prior.result;
  }
  if (row.settled) {
    return Promise.resolve(outcome(ctx, row));
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.host.signal, stop.signal]);
  const result = processLifetime(ctx, row, signal).finally(() => ctx.active.delete(row.run));
  ctx.active.set(row.run, { stop, result });
  return result;
}

function wake(ctx: Context, id: string): void {
  if (id.startsWith("batch:") || id.startsWith("child:") || ctx.host.signal.aborted || ctx.active.has(id)) {
    return;
  }
  const row = ctx.rows.read(id);
  if (row && !row.settled) {
    void resume(ctx, row).catch((error: unknown) => {
      if (!ctx.host.signal.aborted) {
        ctx.host.failed(error);
      }
    });
  }
}

async function cancel(ctx: Context, row: Lifetime): Promise<unknown> {
  const cancelled = ctx.rows.cancel(row, ctx.journal);
  ctx.active.get(row.run)?.stop.abort();
  const result = await resume(ctx, cancelled);
  const latest = current(ctx, row.run);
  if (!latest.settled) {
    return resume(ctx, latest);
  }
  return result;
}

function submit(ctx: Context, command: Command): Promise<unknown> | undefined {
  ctx.host.signal.throwIfAborted();
  const { id, action } = command;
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
  const { journal } = ctx;
  if (action === "show") {
    if (!row.live) {
      return Promise.resolve({ endpoint: row });
    }
    const artifact = ctx.rows.broker.artifact(id) ?? ctx.rows.broker.boundArtifact(id);
    return Promise.resolve({
      endpoint: row,
      history: journal.history(id),
      ...journal.read(id),
      ...(artifact && { artifact }),
    });
  }
  if (action === "replay") {
    return Promise.resolve(replay(journal.history(id)));
  }
  if (action === "cancel" && !row.settled) {
    return cancel(ctx, row);
  }
  if (command.observation) {
    journal.capture(id, { input: { kind: "observe", fact: command.observation }, at: Date.now() });
  }
  return resume(ctx, row);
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
  };
  host.signal.addEventListener("abort", () => {
    for (const timer of ctx.timers.values()) {
      clearTimeout(timer);
    }
    ctx.timers.clear();
  });
  for (const row of ctx.rows.pending()) {
    wake(ctx, row.run);
  }
  return { submit: (command: Command) => submit(ctx, command), wake: (id: string) => wake(ctx, id) };
}

export { endpoints };
