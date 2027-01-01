import { Links } from "../adapters/sqlite/links.sqlite.ts";
import { isRetryableRetirementError } from "../run/late-cleanup.policy.ts";
import type { HeldTool } from "../run/lifetime.types.ts";
import { outcome } from "./causal-inspection.ts";
import { currentRow, retireRun, type SettlementContext } from "./run-settlement.ts";
import { cleanupFaultOf, cleanupInput, heldTools } from "./settlement-record.ts";

const RETIRE_STEP_MIN_MS = 12_000;
const RETIRE_RETRY_BACKOFF_MS = 50;

function notifyRetiredAncestors(ctx: SettlementContext, run: string): void {
  ctx.host.changed(run);
  const links = new Links(ctx.store);
  let current = links.parent(run)?.id;
  while (current !== undefined) {
    ctx.host.changed(current);
    current = links.parent(current)?.id;
  }
}

interface DeferredFailure {
  readonly error: unknown;
  readonly held: readonly HeldTool[];
}

/**
 * Settles a deferred retirement, unless another path finished it first. A deferred run had closed
 * and drained its finalizers, so a failure here leaves it its result and is recorded beside it.
 */
function finishDeferredRetirement(ctx: SettlementContext, run: string, failure?: DeferredFailure): boolean {
  return ctx.store.db
    .transaction(() => {
      const latest = ctx.rows.read(run);
      if (!latest || latest.isRetired === true || latest.isRetiring !== true) {
        return false;
      }
      if (latest.live !== undefined) {
        const { cut, revision } = ctx.journal.read(run);
        if (cut.cleanup === "pending") {
          const input = cleanupInput(undefined, failure !== undefined);
          ctx.journal.commit(run, revision, { input, at: Date.now() });
        }
      }
      const { isRetiring: _pending, ...cleared } = latest;
      ctx.rows.save({
        ...cleared,
        ...(failure !== undefined && { cleanupFault: cleanupFaultOf(failure.error, failure.held) }),
        isRetired: failure === undefined,
        settled: true,
      });
      if (failure !== undefined) {
        ctx.rows.quarantineWorkspaceLocks(run);
      }
      return true;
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
  const unstopped: string[] = [];
  try {
    const cleanupError = await retireRun(ctx, latest, {
      deadline: Date.now() + RETIRE_STEP_MIN_MS,
      minCleanupMs: RETIRE_STEP_MIN_MS,
      unstopped,
    });
    if (cleanupError !== undefined) {
      finishDeferredRetirement(ctx, run, { error: cleanupError, held: [] });
      notifyRetiredAncestors(ctx, run);
      return "failed";
    }
    if (finishDeferredRetirement(ctx, run)) {
      notifyRetiredAncestors(ctx, run);
    }
    return "retired";
  } catch (error) {
    ctx.host.signal.throwIfAborted();
    if (isRetryableRetirementError(error)) {
      return "pending";
    }
    finishDeferredRetirement(ctx, run, { error, held: heldTools(latest, unstopped) });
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

/** Only external callers wait for deferred cleanup before reading the outcome. */
async function awaitFinalCallerOutcome(
  ctx: SettlementContext,
  waitDeferred: (id: string, signal: AbortSignal) => Promise<void>,
  options: { readonly id: string; readonly signal: AbortSignal; readonly isBackground: boolean },
): Promise<unknown> {
  const { id, isBackground, signal } = options;
  let latest = currentRow(ctx, id);
  if (!isInternalSubrun(id) && latest.isRetiring === true) {
    await waitDeferred(id, signal);
    latest = currentRow(ctx, id);
    if (latest.fault !== undefined && !isBackground) {
      throw new Error(latest.fault);
    }
  }
  return outcome(ctx, latest);
}

interface ActiveCancelContext {
  readonly rows: SettlementContext["rows"];
  readonly host: Pick<SettlementContext["host"], "signal">;
  readonly active: ReadonlyMap<string, { readonly stop: AbortController; readonly result: Promise<unknown> }>;
}

/**
 * Aborts an in-flight run during cancellation. If that prior attempt failed before closing
 * (for example, lease loss after a crash) yet its finally block retired every tool, cancellation
 * treats the retirement as complete instead of rethrowing the pre-cancel run fault.
 */
async function abortActiveForCancel(ctx: ActiveCancelContext, run: string): Promise<void> {
  const prior = ctx.active.get(run);
  if (prior === undefined) {
    return;
  }
  prior.stop.abort();
  try {
    await prior.result;
  } catch (error) {
    if (ctx.host.signal.aborted) {
      throw error;
    }
    const after = ctx.rows.read(run);
    if (
      after === undefined ||
      !after.settled ||
      after.isRetired !== true ||
      after.cleanupFault !== undefined
    ) {
      throw error;
    }
  }
}

export type { DeferredRetirements };
export {
  abortActiveForCancel,
  abortableSleep,
  awaitFinalCallerOutcome,
  createDeferredRetirements,
  notifyRetiredAncestors,
  retireDeferredOnce,
};
