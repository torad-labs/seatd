import { type Capability, isDirectIsolateEndpoint } from "@seatd/program/capabilities";
import type { Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { interruptInvocation } from "../run/cluster-interrupt.service.ts";
import { cleanupBudgetFor } from "../run/cluster-lifecycle.service.ts";
import { resolveCapabilityAction } from "../run/cluster-order.policy.ts";
import { clusterChecker } from "../run/cluster-runtime.service.ts";
import type { ClusterRuntimeContext } from "../run/cluster-service.service.ts";
import { revokeIsolateScope } from "../run/isolate-endpoint.adapter.ts";
import type { Entry, Receipt } from "../run/reactions.policy.ts";
import type { Checker } from "../run/reactions.service.ts";
import type { Request } from "../run/reactions.types.ts";
import { checkerForSingle } from "./run-single.ts";

interface SettlementContext
  extends Pick<ClusterRuntimeContext, "root" | "rows" | "servicePool" | "subprograms"> {
  readonly journal: ReactionStore;
  readonly host: { readonly signal: AbortSignal; changed(run: string): void };
}

function clusterContext(ctx: SettlementContext, signal: AbortSignal): ClusterRuntimeContext {
  return {
    root: ctx.root,
    rows: ctx.rows,
    broker: ctx.rows.broker,
    servicePool: ctx.servicePool,
    signal,
    ...(ctx.subprograms !== undefined && { subprograms: ctx.subprograms }),
  };
}

// The new epoch owns control, but an earlier sent request still owns its receipt.
// Recovery reads only the old dispatch. It never sends under the successor's key.
async function reconcileDisplaced(
  ctx: SettlementContext,
  row: Lifetime,
  signal = ctx.host.signal,
): Promise<void> {
  const { run, live } = row;
  if (!live) {
    return;
  }
  const { cut } = ctx.journal.read(run);
  if (
    !(
      (cut.invalidated !== undefined || cut.keyedScopes !== undefined) &&
      ctx.journal.queries.hasUnsettledDispatch(run)
    )
  ) {
    return;
  }
  const { entries } = ctx.journal.history(run);
  let settled = Promise.resolve();
  for (const { dispatch, isReplaced, isCancelled } of displaced(entries).values()) {
    settled = settled.then(() => {
      const entry = entries[dispatch - 1];
      const sent = entry?.cut;
      const request = sent?.request;
      if (!(sent && request && entry?.input.kind === "dispatch")) {
        throw new Error("Missing original dispatch");
      }
      const originalDeadline = sent.runDeadline ?? sent.deadline;
      return reconcileRequest(ctx, row, {
        live,
        request,
        dispatch,
        isReplaced,
        isCancelled,
        originalDeadline,
        signal,
        turn: entry.input.turn,
      });
    });
  }
  await settled;
}

function pendingDispatches(entries: readonly Entry[]): Iterable<number> {
  return Array.from(displaced(entries).values(), ({ dispatch }) => dispatch);
}

interface Displacement {
  readonly dispatch: number;
  readonly isReplaced: boolean;
  readonly isCancelled: boolean;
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
        const isReplaced =
          input.kind === "keyed" &&
          prior.activeScopeId === input.scope &&
          prior.keyedScopes?.[input.scope]?.activeKey !== input.key &&
          entry.cut.keyedScopes?.[input.scope]?.activeKey === input.key;
        const isCancelled = input.kind === "invalidate" && input.reason === "cancelled";
        pending.set(prior.request.operation, { dispatch: prior.cause, isReplaced, isCancelled });
      }
    }
  }
  return pending;
}

function isWithdrawing(row: Lifetime, request: Request, owner: Capability | undefined): boolean {
  // A ticket is a revocable request, not an owned provider. Read the
  // existing evidence without waiting for a result whose delivery is held
  // open by this very connection. Retirement closes only this client.
  if (owner !== undefined && row.capLives?.[owner.id]?.kind === "subprogram") {
    return true;
  }
  const client = owner?.kind === "service" && row.capLives?.[owner.id];
  return (
    (client &&
      client.kind === "service" &&
      (request.ticket === undefined || request.ticket.id === client.ticketId)) ||
    (row.ticket !== undefined && request.ticket?.id === row.ticket.id && row.plan.endpoint !== undefined)
  );
}

async function displacedChecker(
  ctx: SettlementContext,
  row: Lifetime,
  live: NonNullable<Lifetime["live"]>,
  { deadline, signal }: { deadline: number; signal: AbortSignal },
): Promise<Checker> {
  const { run, plan, key } = row;
  if (plan.endpoint) {
    return await checkerForSingle(ctx, { run, key, endpoint: plan.endpoint, deadline }, live, signal);
  }
  return clusterChecker(clusterContext(ctx, signal), row, live, { deadlineOverride: deadline });
}

function isIsolated(row: Lifetime, owner: Capability | undefined): boolean {
  let liveKind: string | undefined;
  if (owner !== undefined) {
    liveKind = row.capLives?.[owner.id]?.kind;
  }
  return (
    (row.plan.endpoint !== undefined && isDirectIsolateEndpoint(row.plan.endpoint)) ||
    liveKind === "isolate" ||
    liveKind === "subprogram"
  );
}
function isolateScopeKeyFor(row: Lifetime, owner: Capability | undefined): string {
  if (owner !== undefined) {
    const capLive = row.capLives?.[owner.id];
    if (capLive?.kind === "isolate") {
      return capLive.launchKey;
    }
  }
  return row.key;
}

async function fetchDisplacedReceipt(
  ctx: SettlementContext,
  row: Lifetime,
  options: {
    readonly live: NonNullable<Lifetime["live"]>;
    readonly request: Request;
    readonly owner: Capability | undefined;
    readonly isWithdrawingRequest: boolean;
    readonly shouldInterrupt: boolean;
    readonly isCancelled: boolean;
    readonly deadline: number;
    readonly signal: AbortSignal;
    readonly turn: string | null | undefined;
  },
): Promise<{ readonly receipt: Receipt | undefined; readonly isIsolatedAbort: boolean }> {
  const { live, request, owner, isWithdrawingRequest, shouldInterrupt, isCancelled, deadline, signal, turn } =
    options;
  const checker = await displacedChecker(ctx, row, live, { deadline, signal });
  let mode: "recorded" | undefined;
  if (isWithdrawingRequest || shouldInterrupt) {
    mode = "recorded";
  }
  let receipt = await checker.lookup(request, mode);
  if (shouldInterrupt && !receipt) {
    signal.throwIfAborted();
    if (isIsolated(row, owner)) {
      if (isCancelled) {
        revokeIsolateScope(isolateScopeKeyFor(row, owner), ctx.rows.broker);
        receipt = await checker.lookup(request, "recorded");
        if (receipt) {
          return { receipt, isIsolatedAbort: false };
        }
      }
      return { receipt: undefined, isIsolatedAbort: true };
    }
    await interruptInvocation(ctx.root, row, request, { deadline, signal, turn });
    receipt = await checker.lookup(request);
  }
  return { receipt, isIsolatedAbort: false };
}

async function reconcileRequest(
  ctx: SettlementContext,
  row: Lifetime,
  {
    live,
    request,
    dispatch,
    isReplaced,
    isCancelled,
    originalDeadline,
    signal,
    turn,
  }: Displacement & {
    live: NonNullable<Lifetime["live"]>;
    request: Request;
    originalDeadline: number;
    turn: string | null | undefined;
    signal: AbortSignal;
  },
): Promise<void> {
  const { run, plan } = row;
  if (plan.objective.contract?.effects[request.action]?.caller === true) {
    return;
  }
  const owner = resolveCapabilityAction(plan.caps ?? [], request.action)?.capability;
  // No read can prove the effect of an interrupted PTY write. Never synthesize
  // evidence from a fresh screen; the superseded dispatch remains inspectable.
  if (isReplaced && owner?.kind === "terminal") {
    return;
  }
  const withdrawing = isWithdrawing(row, request, owner);
  const isSuperseded = isReplaced && !withdrawing;
  const shouldInterrupt = (isSuperseded || (isCancelled && !withdrawing)) && owner?.kind !== "terminal";
  const { cut } = ctx.journal.read(run);
  let deadline = Date.now() + (plan.endpoint?.cleanupMs ?? cleanupBudgetFor(row));
  if (isSuperseded && cut.phase !== "closed") {
    deadline = Math.min(originalDeadline, cut.runDeadline ?? cut.deadline);
  }
  const { receipt, isIsolatedAbort } = await fetchDisplacedReceipt(ctx, row, {
    live,
    request,
    owner,
    isWithdrawingRequest: withdrawing,
    shouldInterrupt,
    isCancelled,
    deadline,
    signal,
    turn,
  });
  if (isIsolatedAbort) {
    return;
  }
  signal.throwIfAborted();
  recordDisplaced(ctx, { run, dispatch }, receipt, withdrawing);
}

function recordDisplaced(
  ctx: SettlementContext,
  { run, dispatch }: { run: string; dispatch: number },
  receipt: Receipt | undefined,
  isWithdrawingRequest: boolean,
): void {
  if (!receipt && isWithdrawingRequest) {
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

export { clusterContext, pendingDispatches, reconcileDisplaced };
