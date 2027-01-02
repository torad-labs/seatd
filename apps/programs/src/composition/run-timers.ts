import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { cleanupBudgetFor } from "../run/cluster-lifecycle.service.ts";
import { sleepUntilOrAbort } from "../run/endpoint-wait.adapter.ts";
import { LEASE_RENEW_INTERVAL_MS, verifyAndRenewLease } from "../run/lease-fence.adapter.ts";
import type { Cut } from "../run/reactions.policy.ts";
import { releaseAllStreams } from "./stream-driver.ts";

interface TimerContext {
  readonly journal: ReactionStore;
  readonly rows: Endpoints;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly host: { readonly signal: AbortSignal; wakeDeadline?(run: string): void };
  readonly root: string;
}

const MAX_DELAY = 2_147_483_647;
const MIN_LEASE_TTL_MS = 1000;

function earliestRunDeadline(ctx: TimerContext, run: string, fallbackDeadline: number): number {
  let due = fallbackDeadline;
  if (ctx.journal.list().includes(run)) {
    const { cut } = ctx.journal.read(run);
    if (cut.deadline < due) {
      due = cut.deadline;
    }
    if (cut.timer?.status === "pending" && cut.timer.deadline < due) {
      due = cut.timer.deadline;
    }
    for (const record of Object.values(cut.awakeables ?? {})) {
      if (record.status === "pending" && record.deadline < due) {
        due = record.deadline;
      }
    }
  }
  return due;
}

/** Wakes the run at its earliest deadline. True when that has already passed, so no timer will: drive on now. */
function scheduleDeadline(
  ctx: TimerContext,
  run: string,
  deadline: number,
  onWake: (id: string) => void,
): boolean {
  const effective = earliestRunDeadline(ctx, run, deadline);
  const delay = effective - Date.now();
  const prior = ctx.timers.get(run);
  if (prior !== undefined) {
    clearTimeout(prior);
    ctx.timers.delete(run);
  }
  // The link or batch owns the outer timeout. Only park an earlier local wait here.
  if ((run.startsWith("batch:") || run.startsWith("child:")) && effective >= deadline) {
    return false;
  }
  if (delay <= 0) {
    return true;
  }
  if (effective === Number.MAX_SAFE_INTEGER) {
    return false;
  }
  const timer = setTimeout(
    () => {
      ctx.timers.delete(run);
      if (Date.now() < effective) {
        scheduleDeadline(ctx, run, deadline, onWake);
        return;
      }
      (ctx.host.wakeDeadline ?? onWake)(run);
    },
    Math.min(MAX_DELAY, delay),
  );
  ctx.timers.set(run, timer);
  return false;
}

interface RenewalContext extends TimerContext {
  host: { signal: AbortSignal; failed(error: unknown): void };
  active: ReadonlyMap<string, { stop: AbortController }>;
  renewals: Map<string, ReturnType<typeof setInterval>>;
  wake(id: string): void;
}

function stopRenewal(ctx: RenewalContext, id: string, error: unknown): void {
  clearInterval(ctx.renewals.get(id));
  ctx.renewals.delete(id);
  ctx.host.failed(new Error(`Cannot renew program ${id}: ${String(error)}`));
}

function leaseFault(ctx: RenewalContext, id: string, error: unknown): void {
  if (ctx.host.signal.aborted) {
    return;
  }
  const current = ctx.rows.read(id);
  if (current !== undefined && !current.settled) {
    ctx.rows.save({ ...current, fault: String(error) });
    const active = ctx.active.get(id);
    if (active) {
      active.stop.abort();
    } else {
      ctx.wake(id);
    }
  }
}

function renew(ctx: RenewalContext, id: string): void {
  const { signal } = ctx.host;
  if (signal.aborted) {
    return;
  }
  try {
    const latest = ctx.rows.read(id);
    if (!latest || latest.settled || latest.cancelled || latest.fault !== undefined) {
      return;
    }
    const cut = latest.live && ctx.journal.read(id).cut;
    if (cut?.phase === "closed") {
      return;
    }
    const due = cut?.deadline ?? latest.started + latest.plan.objective.timeoutMs;
    const deadline = Math.min(due, Date.now() + LEASE_RENEW_INTERVAL_MS);
    for (const lease of Object.values(latest.leaseBindings ?? {})) {
      void verifyAndRenewLease(ctx.root, lease, {
        ttlMs: Math.max(MIN_LEASE_TTL_MS, due - Date.now() + cleanupBudgetFor(latest)),
        limit: { deadline, signal },
      })
        .catch((error: unknown) => leaseFault(ctx, id, error))
        .catch((error: unknown) => stopRenewal(ctx, id, error));
    }
  } catch (error) {
    stopRenewal(ctx, id, error);
  }
}

function startRenewal(ctx: RenewalContext, id: string): void {
  if (!ctx.renewals.has(id)) {
    ctx.renewals.set(
      id,
      setInterval(() => renew(ctx, id), LEASE_RENEW_INTERVAL_MS),
    );
  }
}

function activeDeadline(due: number, timeoutMs: number): number {
  if (due === Number.MAX_SAFE_INTEGER) {
    return Date.now() + timeoutMs;
  }
  return due;
}

function registerAbortCleanup(ctx: {
  readonly host: { readonly signal: AbortSignal; failed?(error: unknown): void };
  readonly rows: Endpoints;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly renewals: Map<string, ReturnType<typeof setInterval>>;
}): void {
  ctx.host.signal.addEventListener("abort", () => {
    for (const timer of ctx.timers.values()) {
      clearTimeout(timer);
    }
    ctx.timers.clear();
    try {
      releaseAllStreams(ctx.rows, { onError: (error: unknown): void => ctx.host.failed?.(error) });
    } finally {
      for (const timer of ctx.renewals.values()) {
        clearInterval(timer);
      }
      ctx.renewals.clear();
    }
  });
}

function isReadablePendingRun(
  row: { readonly run: string; readonly live?: unknown },
  journal: ReactionStore,
  host: { failed(error: unknown): void },
): boolean {
  try {
    return row.live === undefined || Boolean(journal.read(row.run));
  } catch (error) {
    host.failed(new Error(`Cannot restore program ${row.run}: ${String(error)}`));
    return false;
  }
}

function restorePendingRuns(
  ctx: {
    readonly journal: ReactionStore;
    readonly active: ReadonlyMap<string, { readonly result: Promise<unknown> }>;
    wake(id: string): void;
  },
  pending: readonly Lifetime[],
  restoring: Map<string, Promise<unknown>>,
): void {
  for (const row of pending) {
    ctx.wake(row.run);
    const starting = ctx.active.get(row.run);
    const isPaused =
      row.live !== undefined && ["waiting", "choosing"].includes(ctx.journal.read(row.run).cut.phase);
    if (starting && row.leaseBindings && isPaused) {
      const clear = (): void => {
        restoring.delete(row.run);
      };
      restoring.set(row.run, starting.result);
      void starting.result.then(clear, clear);
    }
  }
}

function createCoordinatorRestorer(
  ctx: Parameters<typeof restorePendingRuns>[0],
  pending: readonly Lifetime[],
  options: { readonly shouldDefer?: boolean; onRestore(): void },
): { readonly restoring: Map<string, Promise<unknown>>; restore(): void } {
  const restoring = new Map<string, Promise<unknown>>();
  let hasRestored = false;
  const restore = (): void => {
    if (hasRestored) {
      return;
    }
    hasRestored = true;
    restorePendingRuns(ctx, pending, restoring);
    options.onRestore();
  };
  if (options.shouldDefer !== true) {
    restore();
  }
  return { restoring, restore };
}

async function waitPendingSingleTimer(
  journal: ReactionStore,
  run: string,
  options: { readonly cut: Cut; readonly specDeadline: number; readonly signal: AbortSignal },
): Promise<boolean> {
  const { cut, specDeadline, signal } = options;
  if (cut.timer?.status !== "pending") {
    return false;
  }
  const due = Math.min(cut.timer.deadline, cut.deadline, specDeadline);
  await sleepUntilOrAbort(due, signal);
  const nowMs = Date.now();
  const latest = journal.read(run);
  const hasElapsed =
    nowMs >= latest.cut.deadline ||
    (latest.cut.timer?.status === "pending" && nowMs >= latest.cut.timer.deadline);
  if (latest.cut.phase === "waiting" && hasElapsed) {
    journal.commit(run, latest.revision, { input: { kind: "expire" }, at: nowMs });
    return true;
  }
  return false;
}

function recordRunFailure(
  ctx: {
    readonly rows: Endpoints;
    readonly host: { readonly signal: AbortSignal; changed(run: string): void };
  },
  id: string,
  options: { readonly error: unknown; readonly isBackground: boolean },
): void {
  ctx.host.signal.throwIfAborted();
  const latest = ctx.rows.read(id);
  if (latest === undefined) {
    throw new Error("Unknown endpoint");
  }
  ctx.rows.save({ ...latest, fault: String(options.error) });
  if (latest.live) {
    ctx.host.changed(id);
  }
  if (!options.isBackground) {
    throw options.error;
  }
}

export {
  activeDeadline,
  createCoordinatorRestorer,
  isReadablePendingRun,
  recordRunFailure,
  registerAbortCleanup,
  scheduleDeadline,
  startRenewal,
  waitPendingSingleTimer,
};
