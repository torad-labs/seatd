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
import { replay } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { admit } from "./endpoint-admission.ts";
import {
  clusterContext,
  currentRow,
  isMultiCap,
  scheduleDeadline,
  settleRun,
} from "./endpoint-settlement.ts";
import { driveSingle, guardedJournal } from "./endpoint-single.ts";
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
  if ((cut.finalizers ?? []).some((entry) => entry.status === "draining")) {
    await drainClusterFinalizers(clusterCtx, activeRow, {
      journal: guardedJournal(ctx.journal, signal),
      primary,
    });
  }
  if (cut.phase === "closed" || cut.phase === "waiting" || cut.phase === "choosing") {
    if (cut.phase === "waiting") {
      scheduleDeadline(ctx, run, row.started + row.plan.objective.timeoutMs, (id) => wake(ctx, id));
    }
    return;
  }
  await pollClusterStreams(clusterCtx, activeRow, ctx.journal);
  const checker = clusterChecker(clusterCtx, activeRow, primary);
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
    return { cut: ctx.journal.read(row.run).cut };
  }
  return { cancelled: Boolean(row.cancelled), expired: !row.cancelled };
}

async function processLifetime(ctx: Context, row: Lifetime, signal: AbortSignal): Promise<unknown> {
  const { run: id, key, plan, started } = row;
  const deadline = started + plan.objective.timeoutMs;
  scheduleDeadline(ctx, id, deadline, (runId) => wake(ctx, runId));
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
      const latest = currentRow(ctx, id);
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
  return outcome(ctx, currentRow(ctx, id));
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
  const latest = currentRow(ctx, row.run);
  if (!latest.settled) {
    return resume(ctx, latest);
  }
  return result;
}

function applyRunInput(ctx: Context, row: Lifetime, command: Command): Lifetime {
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
  if (action === "show") {
    if (!row.live) {
      return Promise.resolve({ endpoint: row });
    }
    const artifact = ctx.rows.broker.artifact(id) ?? ctx.rows.broker.boundArtifact(id);
    return Promise.resolve({
      endpoint: row,
      history: ctx.journal.history(id),
      ...ctx.journal.read(id),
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
