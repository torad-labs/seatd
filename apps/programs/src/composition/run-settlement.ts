import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import {
  cleanupBudgetFor,
  drainClusterFinalizers,
  retireClusterCapabilities,
} from "../run/cluster-lifecycle.service.ts";
import { pollClusterStreams } from "../run/cluster-streams.service.ts";
import { exitedTerminals, terminalRecovery } from "../run/finalizer-terminal.service.ts";
import { canDeferRetirement } from "../run/late-cleanup.policy.ts";
import { recoverLeases } from "../run/lease-recovery.adapter.ts";
import type { Cut } from "../run/reactions.types.ts";
import type { ServicePool } from "../run/service-pool.service.ts";
import type { SubprogramRuntime } from "../run/subprogram.types.ts";
import { clusterContext, reconcileDisplaced } from "./displaced-requests.ts";
import type { PolicyRunnerRuntime } from "./policy-runner.ts";
import { guardedJournal, isReadyToRetire, settleSingle } from "./run-single.ts";
import { scheduleDeadline } from "./run-timers.ts";
import {
  closingError,
  heldTools,
  persistLiveSettlement,
  type SettlementOutcome,
} from "./settlement-record.ts";
import {
  holdForStreams,
  nextStreamWakeDeadline,
  retireRunStreams,
  runSerializedStreamPoll,
} from "./stream-driver.ts";

interface SettlementContext {
  readonly store: WorkflowStore;
  readonly root: string;
  readonly rows: Endpoints;
  readonly servicePool: ServicePool;
  readonly journal: ReactionStore;
  readonly host: {
    readonly signal: AbortSignal;
    changed(run: string): void;
    failed?(error: unknown): void;
  };
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  policyRunner?: PolicyRunnerRuntime;
  subprograms?: SubprogramRuntime;
  closeAttachmentsOf?(parentRun: string): Promise<void>;
  onDeferredRetirement?(run: string): void;
}

function isMultiCap(row: Lifetime): boolean {
  return (
    (row.plan.caps !== undefined && row.plan.caps.length > 0) ||
    (row.plan.endpoint === undefined && (row.plan.objective.extension?.ports.length ?? 0) > 0)
  );
}

function isCleanDisposition(ctx: SettlementContext, row: Lifetime): boolean {
  if (row.fault !== undefined || row.cancelled === true || !row.live) {
    return false;
  }
  const { cut } = ctx.journal.read(row.run);
  return (
    cut.pendingDisposition !== undefined ||
    cut.disposition === "failure" ||
    (cut.invalidated !== undefined &&
      cut.invalidated !== "cancelled" &&
      cut.finalizers?.some((entry) => entry.status === "draining" || entry.status === "drained") === true)
  );
}

function currentRow(ctx: SettlementContext, run: string): Lifetime {
  ctx.host.signal.throwIfAborted();
  const row = ctx.rows.read(run);
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  return row;
}

async function recoverDrainingLeases(
  ctx: SettlementContext,
  row: Lifetime,
  options: { isRestoring: boolean; cut: Cut | undefined; signal: AbortSignal },
): Promise<void> {
  const { isRestoring, cut, signal } = options;
  if (isRestoring && row.leaseBindings && row.fault === undefined && cut?.cleanup === "pending") {
    const limit = { signal, deadline: Date.now() + cleanupBudgetFor(row) };
    // Release follows the last receipt, even when the stack started empty.
    const isRetiring = !cut.finalizers?.some((entry) => entry.status === "draining");
    const terminalReads = terminalRecovery(row, cut);
    const recovered = await recoverLeases(row, { root: ctx.root, limit, isRetiring, terminalReads });
    signal.throwIfAborted();
    ctx.rows.save({ ...currentRow(ctx, row.run), leaseBindings: recovered.leaseBindings ?? {} });
  }
}

interface RetireOptions {
  readonly deadline: number;
  readonly minCleanupMs?: number;
  readonly unstopped?: string[];
  /** Recovery retry for a settled run: skip finalizers and leave leases for the caller. */
  readonly isRecovery?: true;
}

async function retireRun(ctx: SettlementContext, row: Lifetime, options: RetireOptions): Promise<unknown> {
  const { signal } = ctx.host;
  const { deadline, minCleanupMs, unstopped, isRecovery } = options;
  const isClean = isRecovery !== true && isCleanDisposition(ctx, row);
  if (!isMultiCap(row)) {
    const finalizerError = await settleSingle(ctx, row, {
      deadline,
      signal,
      isClean,
      ...(minCleanupMs !== undefined && { minCleanupMs }),
      ...(isRecovery && { isRecovery }),
    });
    await ctx.closeAttachmentsOf?.(row.run);
    return finalizerError;
  }
  const clusterCtx = clusterContext(ctx, signal);
  let finalizerError: unknown;
  if (row.live && isRecovery !== true) {
    try {
      const journal = guardedJournal(ctx.journal, signal);
      await drainClusterFinalizers(clusterCtx, row, { journal, primary: row.live });
    } catch (error) {
      finalizerError = error;
    }
  }
  signal.throwIfAborted();
  let exited: ReadonlySet<string> = new Set<string>();
  if (row.live) {
    exited = exitedTerminals(row, ctx.journal.read(row.run).cut);
  }
  await retireClusterCapabilities({ ...clusterCtx, exited }, row, {
    isClean: isClean && finalizerError === undefined,
    ...(minCleanupMs !== undefined && { minCleanupMs }),
    ...(unstopped !== undefined && { unstopped }),
  });
  await ctx.subprograms?.closeChildrenOf(row.run, { signal });
  await ctx.closeAttachmentsOf?.(row.run);
  return finalizerError;
}

async function attemptRunRetirement(
  ctx: SettlementContext,
  run: string,
  options: { readonly latest: Lifetime; readonly deadline: number },
): Promise<SettlementOutcome> {
  const beforeRetire = currentRow(ctx, run);
  const unstopped: string[] = [];
  const isClosedBeforeRetire =
    beforeRetire.fault === undefined &&
    beforeRetire.cancelled !== true &&
    beforeRetire.live !== undefined &&
    ctx.journal.read(run).cut.phase === "closed";
  try {
    const cleanupError = await retireRun(ctx, beforeRetire, { deadline: options.deadline, unstopped });
    return { isRetired: true, cleanupError };
  } catch (error) {
    // Before admission there is no journal or application to quarantine.
    // Keep the reservation withdrawing until its release is acknowledged.
    if (!options.latest.live && options.latest.cancelled && run.startsWith("batch:")) {
      throw error;
    }
    const afterRetire = currentRow(ctx, run);
    let afterCut: Cut | undefined;
    if (afterRetire.live !== undefined) {
      ({ cut: afterCut } = ctx.journal.read(run));
    }
    if (canDeferRetirement(afterRetire, afterCut, { isClosedBeforeRetire, error })) {
      return { isRetired: false, isDeferred: true, cleanupError: undefined };
    }
    return { isRetired: false, cleanupError: error, held: heldTools(afterRetire, unstopped) };
  }
}

async function retireStreamsAndCapabilities(
  ctx: SettlementContext,
  latest: Lifetime,
  deadline: number,
): Promise<SettlementOutcome> {
  const { run } = latest;
  let streamError: unknown;
  try {
    await retireRunStreams(ctx, run);
  } catch (error) {
    streamError = error;
  }
  const retirement = await attemptRunRetirement(ctx, run, { latest, deadline });
  if (streamError === undefined || retirement.isDeferred === true) {
    return retirement;
  }
  return {
    isRetired: false,
    cleanupError: retirement.cleanupError ?? streamError,
    ...(retirement.held !== undefined && { held: retirement.held }),
  };
}

async function settleRun(ctx: SettlementContext, row: Lifetime, deadline: number): Promise<void> {
  const { run } = row;
  const latest = currentRow(ctx, run);
  if (latest.settled || !isReadyToRetire(ctx.journal, deadline, latest)) {
    return;
  }
  if (
    latest.fault !== undefined &&
    latest.live !== undefined &&
    ctx.journal.read(run).cut.phase !== "closed"
  ) {
    ctx.journal.capture(run, {
      input: { kind: "invalidate", reason: "cancelled", version: 1 },
      at: Date.now(),
    });
  }
  try {
    await reconcileDisplaced(ctx, latest);
  } catch (error) {
    const current = currentRow(ctx, run);
    ctx.rows.save({ ...current, fault: current.fault ?? String(error) });
  }
  const retirement = await retireStreamsAndCapabilities(ctx, latest, deadline);
  const isResultKept = persistSettlement(ctx, run, retirement);
  const { cleanupError, isDeferred } = retirement;
  clearTimeout(ctx.timers.get(run));
  ctx.timers.delete(run);
  if (latest.live) {
    ctx.host.changed(run);
  } else {
    // A run that never opened has no journal to follow, but its parent may be waiting for it.
    ctx.subprograms?.onRunChanged(run);
  }
  if (isDeferred === true) {
    ctx.onDeferredRetirement?.(run);
    return;
  }
  // An attachment reports its durable failed cleanup to its own continuation, and a run that
  // keeps its result reports the failed cleanup beside it.
  if (cleanupError !== undefined && !isResultKept && !run.startsWith("child:") && !run.startsWith("batch:")) {
    throw closingError(ctx, run, cleanupError);
  }
}

async function waitClusterFrontier(
  ctx: SettlementContext,
  row: Lifetime,
  { signal, wake }: { signal: AbortSignal; wake(id: string): void },
): Promise<boolean> {
  const hasStreams = (row.plan.caps ?? []).some((cap) => cap.kind === "daemon-stream");
  const runDeadline = ctx.journal.read(row.run).cut.deadline;
  if (!hasStreams) {
    return scheduleDeadline(ctx, row.run, runDeadline, wake);
  }
  const { journal } = ctx;
  const streamCtx = clusterContext(ctx, signal);
  const poll = (): Promise<number> =>
    runSerializedStreamPoll(ctx.rows, row.run, { poll: () => pollClusterStreams(streamCtx, row, journal) });
  if (row.run.startsWith("batch:") || row.run.startsWith("child:")) {
    await holdForStreams(streamCtx, row, { journal, poll });
    ctx.host.changed(row.run);
    return true;
  }
  if ((await poll()) > 0) {
    ctx.host.changed(row.run);
    return true;
  }
  return scheduleDeadline(ctx, row.run, nextStreamWakeDeadline(ctx.rows, row, runDeadline), wake);
}

/** Records how the run's cleanup ended. True when a failed cleanup left the run its result. */
function persistSettlement(ctx: SettlementContext, run: string, options: SettlementOutcome): boolean {
  return ctx.store.db
    .transaction(() => {
      const finalRow = currentRow(ctx, run);
      if (options.isDeferred === true) {
        ctx.rows.save({ ...finalRow, isRetired: false, isRetiring: true, settled: true });
        return false;
      }
      if (finalRow.live) {
        return persistLiveSettlement(ctx, finalRow, options);
      }
      let { fault } = finalRow;
      if (options.cleanupError !== undefined) {
        fault = String(options.cleanupError);
      }
      ctx.rows.save({
        ...finalRow,
        ...(fault !== undefined && { fault }),
        isRetired: options.isRetired,
        settled: true,
      });
      return false;
    })
    .immediate();
}

export type { SettlementContext };
export { currentRow, isMultiCap, recoverDrainingLeases, retireRun, settleRun, waitClusterFrontier };
