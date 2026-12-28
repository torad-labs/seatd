import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { EndpointDeadlineError } from "../run/late-cleanup.policy.ts";
import { DaemonRefusal } from "../run/managed.adapter.ts";
import { currentRow, retireRun, type SettlementContext } from "./run-settlement.ts";

const RETIRE_STEP_MIN_MS = 12_000;
const RETIRE_RETRY_BACKOFF_MS = 50;

function isRetryableRetirementError(error: unknown): boolean {
  if (error instanceof EndpointDeadlineError) {
    return true;
  }
  if (error instanceof DaemonRefusal || !(error instanceof Error)) {
    return false;
  }
  return error.message.includes("daemon connection unavailable");
}

function isChildUnretired(childRow: Lifetime | undefined): boolean {
  if (childRow === undefined || childRow.fault !== undefined) {
    return false;
  }
  return !childRow.settled || childRow.isRetiring === true || childRow.isRetired === false;
}

function isDeferredSlotRetirement(
  links: Links,
  leases: Endpoints,
  options: { readonly run: string; readonly lifetime: Lifetime | undefined },
): boolean {
  const { lifetime, run } = options;
  if (!lifetime?.settled || lifetime.fault !== undefined) {
    return false;
  }
  if (lifetime.isRetiring === true) {
    return true;
  }
  const queue = links.list(run).map((link) => link.child);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const childId = queue.shift();
    if (childId !== undefined && !visited.has(childId)) {
      visited.add(childId);
      if (isChildUnretired(leases.read(childId))) {
        return true;
      }
      for (const nested of links.list(childId)) {
        queue.push(nested.child);
      }
    }
  }
  return false;
}

function notifyRetiredAncestors(ctx: SettlementContext, run: string): void {
  ctx.host.changed(run);
  const links = new Links(ctx.store);
  const visited = new Set<string>([run]);
  let current = links.parent(run)?.id;
  while (current !== undefined && !visited.has(current)) {
    visited.add(current);
    ctx.host.changed(current);
    current = links.parent(current)?.id;
  }
}

function completeDeferredRetirement(ctx: SettlementContext, run: string): boolean {
  return ctx.store.db
    .transaction(() => {
      const latest = ctx.rows.read(run);
      if (!latest || latest.isRetired === true || latest.isRetiring !== true) {
        return false;
      }
      if (latest.live !== undefined) {
        const { cut, revision } = ctx.journal.read(run);
        if (cut.cleanup === "pending") {
          const settled = ctx.journal.commit(run, revision, {
            input: { kind: "settleCleanup", result: "proven" },
            at: Date.now(),
          });
          if (!settled) {
            throw new Error("Endpoint changed during deferred cleanup");
          }
        }
      }
      const { isRetiring: _pending, ...cleared } = latest;
      ctx.rows.save({ ...cleared, isRetired: true, settled: true });
      return true;
    })
    .immediate();
}

function failDeferredRetirement(ctx: SettlementContext, run: string, error: unknown): void {
  ctx.store.db
    .transaction(() => {
      const latest = ctx.rows.read(run);
      if (!latest || latest.isRetired === true || latest.isRetiring !== true) {
        return;
      }
      const fault = latest.fault ?? String(error);
      if (latest.live !== undefined && ctx.journal.read(run).cut.cleanup === "pending") {
        ctx.journal.commit(run, ctx.journal.read(run).revision, {
          input: { kind: "settleCleanup", result: "failed" },
          at: Date.now(),
        });
      }
      const { isRetiring: _pending, ...cleared } = latest;
      ctx.rows.save({ ...cleared, fault, isRetired: false, settled: true });
    })
    .immediate();
}

async function retireDeferredOnce(
  ctx: SettlementContext,
  run: string,
): Promise<"retired" | "pending" | "failed"> {
  ctx.host.signal.throwIfAborted();
  const latest = ctx.rows.read(run);
  if (!latest || latest.isRetired === true || latest.isRetiring !== true) {
    return "retired";
  }
  try {
    const cleanupError = await retireRun(ctx, latest, {
      deadline: Date.now() + RETIRE_STEP_MIN_MS,
      minCleanupMs: RETIRE_STEP_MIN_MS,
    });
    if (cleanupError !== undefined) {
      failDeferredRetirement(ctx, run, cleanupError);
      notifyRetiredAncestors(ctx, run);
      return "failed";
    }
    if (completeDeferredRetirement(ctx, run)) {
      notifyRetiredAncestors(ctx, run);
    }
    return "retired";
  } catch (error) {
    ctx.host.signal.throwIfAborted();
    if (isRetryableRetirementError(error)) {
      return "pending";
    }
    failDeferredRetirement(ctx, run, error);
    notifyRetiredAncestors(ctx, run);
    return "failed";
  }
}

function abortableSleep(signal: AbortSignal, ms: number): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  const gate = Promise.withResolvers<void>();
  const done = (): void => gate.resolve();
  const timer = setTimeout(done, ms);
  signal.addEventListener("abort", done, { once: true });
  return gate.promise.finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", done);
  });
}

interface DeferredRetirements {
  schedule(run: string): void;
  wait(run: string, signal: AbortSignal): Promise<void>;
  restore(): void;
}

async function driveDeferredLoop(ctx: SettlementContext, run: string): Promise<void> {
  if (ctx.host.signal.aborted) {
    return;
  }
  const status = await retireDeferredOnce(ctx, run);
  if (status !== "pending" || ctx.host.signal.aborted) {
    return;
  }
  await abortableSleep(ctx.host.signal, RETIRE_RETRY_BACKOFF_MS);
  return await driveDeferredLoop(ctx, run);
}

function waitForInFlightRetirement(
  pending: Promise<void>,
  signal: AbortSignal,
  hostSignal: AbortSignal,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void pending.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted || hostSignal.aborted) {
          reject(signal.reason ?? hostSignal.reason);
          return;
        }
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function createDeferredRetirements(ctx: SettlementContext): DeferredRetirements {
  const inFlight = new Map<string, Promise<void>>();

  function ensureInFlight(run: string): Promise<void> {
    const existing = inFlight.get(run);
    if (existing !== undefined) {
      return existing;
    }
    const work = driveDeferredLoop(ctx, run).finally(() => {
      inFlight.delete(run);
    });
    inFlight.set(run, work);
    return work;
  }

  function schedule(run: string): void {
    if (ctx.host.signal.aborted || inFlight.has(run)) {
      return;
    }
    const pending = ensureInFlight(run);
    void pending.catch((error: unknown) => {
      if (!ctx.host.signal.aborted) {
        ctx.host.failed?.(error);
      }
    });
  }

  function wait(run: string, signal: AbortSignal): Promise<void> {
    if (ctx.rows.read(run)?.isRetiring !== true) {
      return Promise.resolve();
    }
    signal.throwIfAborted();
    return waitForInFlightRetirement(ensureInFlight(run), signal, ctx.host.signal);
  }

  function restore(): void {
    for (const row of ctx.rows.retiring()) {
      schedule(row.run);
    }
  }

  return { schedule, wait, restore };
}

function isInternalSubrun(id: string): boolean {
  return id.startsWith("child:") || id.startsWith("batch:");
}

async function awaitDeferredCallerRow(
  ctx: SettlementContext,
  waitDeferred: (id: string, signal: AbortSignal) => Promise<void>,
  options: { readonly id: string; readonly signal: AbortSignal; readonly isBackground: boolean },
): Promise<Lifetime> {
  const { id, isBackground, signal } = options;
  let latest = currentRow(ctx, id);
  if (!isInternalSubrun(id) && latest.isRetiring === true) {
    await waitDeferred(id, signal);
    latest = currentRow(ctx, id);
    if (latest.fault !== undefined && !isBackground) {
      throw new Error(latest.fault);
    }
  }
  return latest;
}

export type { DeferredRetirements };
export { awaitDeferredCallerRow, createDeferredRetirements, isDeferredSlotRetirement, retireDeferredOnce };
