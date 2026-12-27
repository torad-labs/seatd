import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { interruptInvocation } from "../run/cluster-interrupt.service.ts";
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
  for (const { dispatch, replaced } of displaced(entries).values()) {
    settled = settled.then(() => {
      const request = entries[dispatch - 1]?.cut.request;
      if (!request) {
        throw new Error("Missing original dispatch");
      }
      return reconcileRequest(ctx, row, { live, request, dispatch, replaced });
    });
  }
  await settled;
}

function pendingDispatches(entries: readonly Entry[]): Iterable<number> {
  return Array.from(displaced(entries).values(), ({ dispatch }) => dispatch);
}

interface Displacement {
  readonly dispatch: number;
  readonly replaced: boolean;
}

function displaced(entries: readonly Entry[]): Map<string, Displacement> {
  const pending = new Map<string, Displacement>();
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
        // A turn in a different scope is not authority to interrupt the old
        // operation. Only an actual replacement of its owning epoch is.
        const replaced =
          input.kind === "keyed" &&
          prior.activeScopeId === input.scope &&
          prior.keyedScopes?.[input.scope]?.activeKey !== input.key &&
          entry.cut.keyedScopes?.[input.scope]?.activeKey === input.key;
        pending.set(prior.request.operation, { dispatch: prior.cause, replaced });
      }
    }
  }
  return pending;
}

async function reconcileRequest(
  ctx: SettlementContext,
  row: Lifetime,
  {
    live,
    request,
    dispatch,
    replaced,
  }: { live: NonNullable<Lifetime["live"]>; request: Request; dispatch: number; replaced: boolean },
): Promise<void> {
  const { run, plan, key } = row;
  const { signal } = ctx.host;
  const owner = resolveCapabilityAction(plan.caps ?? [], request.action)?.capability;
  // No read can prove the effect of an interrupted PTY write. Never synthesize
  // evidence from a fresh screen; the superseded dispatch remains inspectable.
  if (replaced && owner?.kind === "terminal") {
    return;
  }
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
  const client = owner?.kind === "service" && row.capLives?.[owner.id];
  const withdrawing =
    (client &&
      client.kind === "service" &&
      (request.ticket === undefined || request.ticket.id === client.ticketId)) ||
    (row.ticket !== undefined && request.ticket?.id === row.ticket.id && plan.endpoint !== undefined);
  let receipt = await checker.lookup(request, withdrawing || replaced ? "recorded" : undefined);
  if (replaced && !withdrawing && !receipt) {
    signal.throwIfAborted();
    await interruptInvocation(ctx.root, row, request, { deadline, signal });
    // A transport acknowledgement is not proof that the old process stopped.
    // Require its own application result before reusing the command binding.
    receipt = await checker.lookup(request);
  }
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
