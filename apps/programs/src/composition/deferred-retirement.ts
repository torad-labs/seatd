import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { EndpointDeadlineError } from "../run/late-cleanup.policy.ts";
import { DaemonRefusal } from "../run/managed.adapter.ts";
import { retireRun, type SettlementContext } from "./run-settlement.ts";

const RETIRE_STEP_MIN_MS = 1000;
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
  restore(): void;
}

function createDeferredRetirements(ctx: SettlementContext): DeferredRetirements {
  const inFlight = new Set<string>();

  async function drive(run: string): Promise<void> {
    if (ctx.host.signal.aborted) {
      return;
    }
    const status = await retireDeferredOnce(ctx, run);
    if (status !== "pending" || ctx.host.signal.aborted) {
      return;
    }
    await abortableSleep(ctx.host.signal, RETIRE_RETRY_BACKOFF_MS);
    return await drive(run);
  }

  function schedule(run: string): void {
    if (ctx.host.signal.aborted || inFlight.has(run)) {
      return;
    }
    inFlight.add(run);
    void drive(run).then(
      () => {
        inFlight.delete(run);
      },
      (error: unknown) => {
        inFlight.delete(run);
        if (!ctx.host.signal.aborted) {
          ctx.host.failed?.(error);
        }
      },
    );
  }

  function restore(): void {
    for (const row of ctx.rows.retiring()) {
      schedule(row.run);
    }
  }

  return { schedule, restore };
}

export type { DeferredRetirements };
export { createDeferredRetirements, isDeferredSlotRetirement, retireDeferredOnce };
