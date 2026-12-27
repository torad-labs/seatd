import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { cleanupBudgetFor } from "../run/cluster-lifecycle.service.ts";
import { resolveCapabilityAction } from "../run/cluster-order.policy.ts";
import { clusterChecker } from "../run/cluster-runtime.service.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import type { Entry } from "../run/reactions.policy.ts";
import type { Checker } from "../run/reactions.service.ts";
import type { Request } from "../run/reactions.types.ts";
import { checkerForSingle } from "./run-single.ts";

interface SettlementContext extends Pick<ClusterRuntimeContext, "root" | "rows" | "servicePool"> {
  readonly journal: ReturnType<typeof reactions>;
  readonly host: { readonly signal: AbortSignal; changed(run: string): void };
}

// The new epoch owns control, but an earlier sent request still owns its receipt.
// Recovery reads only the old dispatch. It never sends under the successor's key.
async function reconcileDisplaced(ctx: SettlementContext, row: Lifetime): Promise<void> {
  const { run, live } = row;
  if (!live) {
    return;
  }
  const { cut } = ctx.journal.read(run);
  if (!(cut.invalidated || cut.keyedScopes)) {
    return;
  }
  const { entries } = ctx.journal.history(run);
  let settled = Promise.resolve();
  for (const dispatch of pendingDispatches(entries)) {
    settled = settled.then(() => {
      const request = entries[dispatch - 1]?.cut.request;
      if (!request) {
        throw new Error("Missing original dispatch");
      }
      return reconcileRequest(ctx, row, { live, request, dispatch });
    });
  }
  await settled;
}

function pendingDispatches(entries: readonly Entry[]): Iterable<number> {
  const pending = new Map<string, number>();
  for (const entry of entries) {
    const { input } = entry;
    if (input.kind === "receipt" || input.kind === "lateReceipt") {
      pending.delete(input.receipt.request.operation);
    } else if (input.kind === "invalidate" || input.kind === "keyed") {
      const prior = entries[entry.seq - 2]?.cut;
      if (
        prior?.phase === "sent" &&
        prior.request &&
        !prior.request.attachment &&
        (entry.cut.phase !== "sent" || entry.cut.request?.operation !== prior.request.operation)
      ) {
        pending.set(prior.request.operation, prior.cause);
      }
    }
  }
  return pending.values();
}

async function reconcileRequest(
  ctx: SettlementContext,
  row: Lifetime,
  { live, request, dispatch }: { live: NonNullable<Lifetime["live"]>; request: Request; dispatch: number },
): Promise<void> {
  const { run, plan, key } = row;
  const { signal } = ctx.host;
  const deadline = Date.now() + (plan.endpoint?.cleanupMs ?? cleanupBudgetFor(row));
  let checker: Checker;
  if (plan.endpoint) {
    checker = await checkerForSingle(ctx, { run, key, endpoint: plan.endpoint, deadline }, live, signal);
  } else {
    checker = clusterChecker(
      { root: ctx.root, rows: ctx.rows, broker: ctx.rows.broker, servicePool: ctx.servicePool, signal },
      row,
      live,
      { deadlineOverride: deadline },
    );
  }
  // A ticket is a revocable request, not an owned provider. Read the
  // existing evidence without waiting for a result whose delivery is held
  // open by this very connection. Retirement closes only this client.
  const owner = resolveCapabilityAction(plan.caps ?? [], request.action)?.capability;
  const client = owner?.kind === "service" && row.capLives?.[owner.id];
  const withdrawing =
    (client &&
      client.kind === "service" &&
      (request.ticket === undefined || request.ticket.id === client.ticketId)) ||
    (row.ticket !== undefined && request.ticket?.id === row.ticket.id && plan.endpoint !== undefined);
  let mode: "recorded" | undefined;
  if (withdrawing) {
    mode = "recorded";
  }
  const receipt = await checker.lookup(request, mode);
  signal.throwIfAborted();
  if (!receipt && withdrawing) {
    return;
  }
  if (!receipt) {
    throw new Error("Missing application evidence for displaced dispatch");
  }
  const { revision } = ctx.journal.read(run);
  if (
    !ctx.journal.commit(run, revision, {
      input: { kind: "lateReceipt", dispatch, receipt },
      at: Date.now(),
    })
  ) {
    throw new Error("Lost displaced dispatch receipt");
  }
}

export { pendingDispatches, reconcileDisplaced };
