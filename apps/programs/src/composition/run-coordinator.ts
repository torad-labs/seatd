/** Single-run execution coordinator for managed programs, capabilities and clusters. */
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { recoverLeases } from "../run/lease-recovery.adapter.ts";
import { replay } from "../run/reactions.policy.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import type { SubprogramRuntime } from "../run/subprogram.types.ts";
import { showEndpoint } from "./causal-inspection.ts";
import { driveCluster } from "./cluster-drive.ts";
import { launchTerminal } from "./command-launch.ts";
import {
  abortActiveForCancel,
  awaitFinalCallerOutcome,
  createDeferredRetirements,
} from "./deferred-retirement.ts";
import { reconcileDisplaced } from "./displaced-requests.ts";
import { createHolds, type Holds, heldChoice } from "./held-environment.ts";
import { acceptCaller, offerCaller } from "./managed-caller.ts";
import { PolicyRunnerRuntime } from "./policy-runner.ts";
import type { Command } from "./program-router.ts";
import { admit, hasManagedCapabilities } from "./run-admission.ts";
import type {
  AttachmentHandlers,
  CancelDisplacedAttachment,
  ContinueRun,
  Controller,
  Host,
} from "./run-host.types.ts";
import {
  captureObservation,
  deliverBackgroundKeyed,
  finishLifetime,
  recordRunFailure,
  resumeInput,
} from "./run-input.ts";
import { currentRow, isMultiCap, recoverDrainingLeases, type SettlementContext } from "./run-settlement.ts";
import { driveSingle } from "./run-single.ts";
import {
  activeDeadline,
  createCoordinatorRestorer,
  isReadablePendingRun,
  registerAbortCleanup,
  scheduleDeadline,
  startRenewal,
} from "./run-timers.ts";
import { hasActiveStreamPoll } from "./stream-driver.ts";
import { resetWorkspace } from "./workspace-reset.ts";

interface Context extends SettlementContext {
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
  recovering: Set<string>;
  holds: Holds;
  finishRestore(id: string): void;
  wake(id: string): void;
  scheduleWake(id: string, when: number): void;
  waitDeferredRetirement(id: string, signal: AbortSignal): Promise<void>;
  continuation: Promise<ContinueRun>;
  cancelDisplacedAttachment?: CancelDisplacedAttachment;
  openings: Map<string, PromiseWithResolvers<void>>;
  store: WorkflowStore;
  renewals: Map<string, ReturnType<typeof setInterval>>;
  host: Host;
}

async function resumeCluster(
  ctx: Context,
  row: Lifetime,
  { isBackground, signal, deadline }: { isBackground: boolean; signal: AbortSignal; deadline: number },
): Promise<void> {
  const id = row.run;
  let bound = row;
  if (isBackground && row.leaseBindings && row.live && !row.cancelled) {
    const recovered = await recoverLeases(row, { root: ctx.root, limit: { signal, deadline } });
    signal.throwIfAborted();
    bound = { ...currentRow(ctx, id), leaseBindings: recovered.leaseBindings ?? {} };
    ctx.rows.save(bound);
  }
  if (isBackground && bound.live) {
    await reconcileDisplaced(ctx, bound, signal);
  }
  ctx.finishRestore(id);
  await driveCluster(ctx, bound, signal);
}

async function processLifetime(
  ctx: Context,
  row: Lifetime,
  options: { readonly signal: AbortSignal; readonly isBackground: boolean },
): Promise<unknown> {
  const { signal, isBackground } = options;
  const { run: id, key, plan, started } = row;
  const due = (row.live && ctx.journal.read(id).cut.deadline) ?? started + plan.objective.timeoutMs;
  const deadline = activeDeadline(due, plan.objective.timeoutMs);
  ctx.scheduleWake(id, due);
  startRenewal(ctx, id);
  try {
    const restoring = ctx.recovering.delete(id);
    const cut = row.live && ctx.journal.read(id).cut;
    if (row.fault !== undefined || cut?.phase === "closed") {
      await recoverDrainingLeases(ctx, row, { isRestoring: restoring, cut, signal });
    } else if (isMultiCap(row)) {
      await resumeCluster(ctx, row, { isBackground: isBackground || restoring, signal, deadline });
    } else if (plan.endpoint) {
      if (restoring) {
        await reconcileDisplaced(ctx, row, signal);
      }
      await driveSingle(ctx, { run: id, key, endpoint: plan.endpoint, deadline }, { row, signal });
    } else {
      throw new Error("Missing endpoint declaration");
    }
  } catch (error) {
    if (!signal.aborted) {
      recordRunFailure(ctx, id, { error, isBackground });
    }
  } finally {
    await ctx.policyRunner?.drainShadows(id, signal);
    await finishLifetime(ctx, row, deadline);
  }
  return await awaitFinalCallerOutcome(ctx, ctx.waitDeferredRetirement, { id, signal, isBackground });
}

function resume(ctx: Context, row: Lifetime, isBackground = false): Promise<unknown> {
  const prior = ctx.active.get(row.run);
  if (prior) {
    return prior.result;
  }
  if (row.settled) {
    return awaitFinalCallerOutcome(ctx, ctx.waitDeferredRetirement, {
      id: row.run,
      signal: ctx.host.signal,
      isBackground,
    });
  }
  const stop = new AbortController();
  const signal = AbortSignal.any([ctx.host.signal, stop.signal]);
  const result = processLifetime(ctx, row, { signal, isBackground }).finally(() =>
    ctx.active.delete(row.run),
  );
  ctx.active.set(row.run, { stop, result });
  return result;
}

function wake(ctx: Context, id: string): void {
  if (id.startsWith("batch:") || id.startsWith("child:") || ctx.host.signal.aborted || ctx.active.has(id)) {
    return;
  }
  const row = ctx.rows.read(id);
  if (row && !row.settled) {
    const begin = (from: Lifetime): Promise<unknown> => resume(ctx, from, true);
    void ctx.holds.start(row, { choice: "wait", isUnattended: true, begin }).catch((error: unknown) => {
      if (!ctx.host.signal.aborted) {
        const latest = ctx.rows.read(id);
        if (latest !== undefined && !latest.settled) {
          ctx.rows.save({ ...latest, fault: String(error) });
        }
      }
    });
  }
}

async function cancel(ctx: Context, row: Lifetime): Promise<unknown> {
  if (!row.cancelled && row.live && ctx.journal.read(row.run).cut.phase === "closed") {
    return resume(ctx, row);
  }
  if (!row.cancelled) {
    ctx.rows.cancel(row, ctx.journal);
  }
  await abortActiveForCancel(ctx, row.run);
  return resume(ctx, currentRow(ctx, row.run));
}
function submit(ctx: Context, command: Command): Promise<unknown> | undefined {
  ctx.host.signal.throwIfAborted();
  const { id, action } = command;
  if (action === "resetWorkspace" && command.workspace !== undefined) {
    return resetWorkspace(ctx, command.workspace);
  }
  let row = ctx.rows.read(id);
  if (!(row || hasManagedCapabilities(command.plan))) {
    return;
  }
  if (action === "run") {
    row = admit(ctx, command, row);
  }
  if (!row) {
    throw new Error("Unknown endpoint");
  }
  if (action === "run" && row.terminalSeat !== undefined) {
    const commandRow = row;
    return launchTerminal(ctx, row, { resume: () => resume(ctx, commandRow) });
  }
  if (action === "show") {
    return Promise.resolve(showEndpoint(ctx, row, ctx.holds.waitingOn(row)));
  }
  if (action === "replay") {
    return Promise.resolve(replay(ctx.journal.history(id)));
  }
  if (action === "cancel" && !row.settled) {
    return cancel(ctx, row);
  }
  if (command.receipt) {
    acceptCaller(ctx, row, command.receipt);
  }
  const begin = (from: Lifetime): Promise<unknown> =>
    resumeInput(ctx, from, command, (updated) => resume(ctx, updated)).then((result) =>
      offerCaller(ctx, from, result),
    );
  return ctx.holds.start(row, { ...heldChoice(command), begin });
}

function buildController(
  ctx: Context,
  binding: PromiseWithResolvers<ContinueRun>,
  restorer: ReturnType<typeof createCoordinatorRestorer>,
): Controller {
  return {
    isActive: (id: string): boolean => ctx.active.has(id) || hasActiveStreamPoll(ctx.rows, id),
    bindAttachments(continuation: ContinueRun, handlers?: AttachmentHandlers): void {
      binding.resolve(continuation);
      if (handlers?.cancelDisplaced !== undefined) {
        ctx.cancelDisplacedAttachment = handlers.cancelDisplaced;
      }
      if (handlers?.closeOpenLinksOf !== undefined) {
        ctx.closeAttachmentsOf = handlers.closeOpenLinksOf;
      }
    },
    bindSubprograms(subprograms: SubprogramRuntime): void {
      ctx.subprograms = subprograms;
    },
    restore: restorer.restore,
    observe: (run: string, fact: Observation): void => captureObservation(ctx, run, fact),
    submit: (command: Command) =>
      restorer.waitRestore(command.id)?.then(() => submit(ctx, command)) ?? submit(ctx, command),
    deliverKeyed(command: Command, onCommitted: () => void): Promise<void> {
      const run = (): void =>
        deliverBackgroundKeyed(ctx, command, {
          onCommitted,
          resume: (row: Lifetime): Promise<unknown> => resume(ctx, row, true),
        });
      return restorer.waitRestore(command.id)?.then(run) ?? Promise.resolve().then(run);
    },
    wake: ctx.wake,
    recoverHeld: ctx.holds.recover,
    sweepHeld: ctx.holds.sweep,
    standsBehind: ctx.holds.behind,
  };
}

function runCoordinator(store: WorkflowStore, root: string, host: Host): Controller {
  host.signal.throwIfAborted();
  const rows = new Endpoints(store);
  const binding = Promise.withResolvers<ContinueRun>();
  const journal = new ReactionStore(store);
  const pending = rows.pending().filter((row) => isReadablePendingRun(row, journal, host));
  const base: Omit<Context, "holds"> = {
    recovering: new Set(pending.map((row) => row.run)),
    finishRestore: (id: string): void => restorer.finishRestore(id),
    wake: (id: string) => wake(ctx, id),
    scheduleWake: (id: string, when: number): void => {
      scheduleDeadline(ctx, id, when, ctx.wake);
    },
    onDeferredRetirement: (id: string) => deferred.schedule(id),
    waitDeferredRetirement: (id: string, signal: AbortSignal) => deferred.wait(id, signal),
    continuation: binding.promise,
    openings: new Map(),
    policyRunner: new PolicyRunnerRuntime(store, { cwd: root, root }),
    store,
    root,
    host,
    rows,
    servicePool: new ServicePool(rows),
    journal,
    active: new Map(),
    timers: new Map(),
    renewals: new Map(),
  };
  const ctx: Context = Object.assign(base, { holds: createHolds(base) });
  const deferred = createDeferredRetirements(ctx);
  registerAbortCleanup(ctx);
  const restorer = createCoordinatorRestorer(ctx, pending, {
    ...(host.shouldDeferRestore !== undefined && { shouldDefer: host.shouldDeferRestore }),
    onRestore: deferred.restore,
  });
  return buildController(ctx, binding, restorer);
}

export { runCoordinator };
