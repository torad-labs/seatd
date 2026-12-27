import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { cleanupBudgetFor } from "../run/cluster-lifecycle.service.ts";
import { LEASE_RENEW_INTERVAL_MS, verifyAndRenewLease } from "../run/lease-fence.adapter.ts";

interface TimerContext {
  readonly journal: ReturnType<typeof reactions>;
  readonly rows: Endpoints;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  readonly host: { readonly signal: AbortSignal };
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
    for (const record of Object.values(cut.awakeables ?? {})) {
      if (record.status === "pending" && record.deadline < due) {
        due = record.deadline;
      }
    }
  }
  return due;
}

function scheduleDeadline(
  ctx: TimerContext,
  run: string,
  deadline: number,
  onWake: (id: string) => void,
): void {
  const effective = earliestRunDeadline(ctx, run, deadline);
  const delay = effective - Date.now();
  if (run.startsWith("batch:") || run.startsWith("child:")) {
    return;
  }
  const prior = ctx.timers.get(run);
  if (prior !== undefined) {
    clearTimeout(prior);
    ctx.timers.delete(run);
  }
  if (delay <= 0 || effective === Number.MAX_SAFE_INTEGER) {
    return;
  }
  const timer = setTimeout(
    () => {
      ctx.timers.delete(run);
      onWake(run);
    },
    Math.min(MAX_DELAY, delay),
  );
  ctx.timers.set(run, timer);
}

function startLeaseRenewals(
  ctx: TimerContext,
  runId: string,
  signal: AbortSignal,
  onFault: () => void,
): ReturnType<typeof setInterval> {
  return setInterval(() => {
    if (signal.aborted) {
      return;
    }
    const latest = ctx.rows.read(runId);
    if (!latest || latest.settled || latest.cancelled) {
      return;
    }
    const cut = latest.live && ctx.journal.read(runId).cut;
    if (latest.fault !== undefined || cut?.phase === "closed") {
      return;
    }
    const due = cut?.deadline ?? latest.started + latest.plan.objective.timeoutMs;
    const deadline = Math.min(due, Date.now() + LEASE_RENEW_INTERVAL_MS);
    for (const lease of Object.values(latest.leaseBindings ?? {})) {
      void verifyAndRenewLease(ctx.root, lease, {
        ttlMs: Math.max(MIN_LEASE_TTL_MS, due - Date.now() + cleanupBudgetFor(latest)),
        limit: { deadline, signal },
      }).catch((error: unknown) => {
        if (!signal.aborted) {
          const current = ctx.rows.read(runId);
          if (current !== undefined && !current.settled) {
            ctx.rows.save({ ...current, fault: String(error) });
            onFault();
          }
        }
      });
    }
  }, LEASE_RENEW_INTERVAL_MS);
}

function startRenewal(
  ctx: TimerContext & {
    active: ReadonlyMap<string, { stop: AbortController }>;
    renewals: Map<string, ReturnType<typeof setInterval>>;
    wake(id: string): void;
  },
  id: string,
): void {
  if (!ctx.renewals.has(id)) {
    ctx.renewals.set(
      id,
      startLeaseRenewals(ctx, id, ctx.host.signal, () => {
        const active = ctx.active.get(id);
        if (active) {
          active.stop.abort();
        } else {
          ctx.wake(id);
        }
      }),
    );
  }
}

function activeDeadline(due: number, timeoutMs: number): number {
  if (due === Number.MAX_SAFE_INTEGER) {
    return Date.now() + timeoutMs;
  }
  return due;
}

export { activeDeadline, scheduleDeadline, startRenewal };
