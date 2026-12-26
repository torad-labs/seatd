import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  endpointChecker,
  type Live,
  openEndpoint,
  retireEndpoint,
  type Spec,
} from "../run/endpoint.adapter.ts";
import { type Cut, type Journal, replay } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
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
  journal: ReturnType<typeof reactions>;
  root: string;
  host: Host;
  timers: Map<string, ReturnType<typeof setTimeout>>;
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
}

const MAX_DELAY = 2_147_483_647;

function schedule(ctx: Context, spec: Spec): void {
  const { run, deadline } = spec;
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

function admit(ctx: Context, command: Command, existing: Lifetime | undefined): Lifetime {
  const { id, plan, subject, ticket } = command;
  if (!plan?.endpoint || subject === undefined) {
    throw new Error("Expected managed endpoint");
  }
  if (existing) {
    if (
      existing.subject !== subject ||
      JSON.stringify(existing.plan) !== JSON.stringify(plan) ||
      JSON.stringify(existing.ticket) !== JSON.stringify(ticket)
    ) {
      throw new Error("Conflicting endpoint admission");
    }
    return existing;
  }
  const { store, journal } = ctx;
  if (store.isRemoved(id) || store.list().some((entry) => entry.id === id) || journal.list().includes(id)) {
    throw new Error("Run ID already in use");
  }
  const row = {
    run: id,
    key: crypto.randomUUID(),
    plan,
    subject,
    started: Date.now(),
    ...(ticket && { ticket }),
  };
  ctx.rows.save(row);
  return row;
}

// A transport reply can arrive after the host has disposed the database.
function guarded(journal: Journal, signal: AbortSignal): Journal {
  return {
    read(run: string): { revision: number; cut: Cut } {
      signal.throwIfAborted();
      return journal.read(run);
    },
    commit(run: string, revision: number, options: Parameters<Journal["commit"]>[2]): Cut | undefined {
      signal.throwIfAborted();
      return journal.commit(run, revision, options);
    },
  };
}

async function advance(ctx: Context, spec: Spec, live: Live, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { run } = spec;
  ctx.host.changed(run);
  const { cut } = ctx.journal.read(run);
  if (cut.phase === "closed" || cut.phase === "waiting" || cut.phase === "choosing") {
    return;
  }
  const checker = await endpointChecker(ctx.root, spec, live, signal);
  await progress(guarded(ctx.journal, signal), run, { checker, now: Date.now });
  return advance(ctx, spec, live, signal);
}

async function drive(ctx: Context, spec: Spec, row: Lifetime, signal: AbortSignal): Promise<void> {
  if (row.cancelled) {
    return;
  }
  if (row.live) {
    return advance(ctx, spec, row.live, signal);
  }
  if (Date.now() >= spec.deadline) {
    return;
  }
  const live = await openEndpoint(ctx.root, spec, signal);
  signal.throwIfAborted();
  ctx.rows.bind(row, live, ctx.journal);
  return advance(ctx, spec, live, signal);
}

function readyToRetire(ctx: Context, spec: Spec, row: Lifetime): boolean {
  if (row.cancelled) {
    return true;
  }
  if (row.live) {
    return ctx.journal.read(row.run).cut.phase === "closed";
  }
  return Date.now() >= spec.deadline;
}

function current(ctx: Context, run: string): Lifetime {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  return row;
}

async function settle(ctx: Context, spec: Spec): Promise<void> {
  const { run } = spec;
  if (!readyToRetire(ctx, spec, current(ctx, run))) {
    return;
  }
  try {
    await retireEndpoint(ctx.root, spec, ctx.host.signal);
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
  const { endpoint } = plan;
  if (!endpoint) {
    throw new Error("Missing endpoint declaration");
  }
  const spec = { run: id, key, endpoint, deadline: started + plan.objective.timeoutMs };
  schedule(ctx, spec);
  try {
    await drive(ctx, spec, row, signal);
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
      await settle(ctx, spec);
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
  // An active drive may already have passed its retirement decision while waiting for evidence.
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
  if (!(row || command.plan?.endpoint)) {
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
    return Promise.resolve({ endpoint: row, history: journal.history(id), ...journal.read(id) });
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
  const ctx: Context = {
    store,
    root,
    host,
    rows: new Endpoints(store),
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
  return {
    submit: (command: Command) => submit(ctx, command),
    wake: (id: string) => wake(ctx, id),
  };
}

export { endpoints };
