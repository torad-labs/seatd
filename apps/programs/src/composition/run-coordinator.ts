/** Single-run execution coordinator for managed programs, capabilities and clusters. */
import { Endpoints, type Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import type { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import type { Observation } from "../run/evidence.policy.ts";
import { recoverLeases } from "../run/lease-recovery.adapter.ts";
import { replay } from "../run/reactions.policy.ts";
import { ServicePool } from "../run/service-pool.service.ts";
import { releaseDaemonStreams } from "../run/stream-observer.adapter.ts";
import { outcome, showEndpoint } from "./causal-inspection.ts";
import { driveCluster } from "./cluster-drive.ts";
import { launchTerminal } from "./command-launch.ts";
import { createDeferredRetirements } from "./deferred-retirement.ts";
import { reconcileDisplaced } from "./displaced-requests.ts";
import { acceptCaller, offerCaller } from "./managed-caller.ts";
import type { Command } from "./program-router.ts";
import { admit } from "./run-admission.ts";
import type { ContinueRun, Controller, Host } from "./run-host.types.ts";
import { captureObservation, resumeInput } from "./run-input.ts";
import {
  currentRow,
  isMultiCap,
  recoverDrainingLeases,
  type SettlementContext,
  settleRun,
} from "./run-settlement.ts";
import { driveSingle } from "./run-single.ts";
import { activeDeadline, scheduleDeadline, startRenewal } from "./run-timers.ts";
import { resetWorkspace } from "./workspace-reset.ts";

interface Context extends SettlementContext {
  active: Map<string, { stop: AbortController; result: Promise<unknown> }>;
  recovering: Set<string>;
  wake(id: string): void;
  scheduleWake(id: string, when: number): void;
  continuation: Promise<ContinueRun>;
  openings: Map<string, PromiseWithResolvers<void>>;
  store: WorkflowStore;
  renewals: Map<string, ReturnType<typeof setInterval>>;
  host: Host;
}

function isRecoverablePause(ctx: Context, id: string): boolean {
  return ["waiting", "choosing"].includes(ctx.journal.read(id).cut.phase);
}
function hasManagedCapabilities(plan: Command["plan"]): boolean {
  return plan?.endpoint !== undefined || (plan?.caps !== undefined && plan.caps.length > 0);
}

async function finishLifetime(ctx: Context, row: Lifetime, deadline: number): Promise<void> {
  if (ctx.host.signal.aborted) {
    return;
  }
  const { run: id, plan } = row;
  try {
    await settleRun(ctx, row, deadline);
  } finally {
    if (ctx.rows.read(id)?.settled) {
      clearInterval(ctx.renewals.get(id));
      ctx.renewals.delete(id);
    }
  }
  const latest = currentRow(ctx, id);
  if (!latest.settled && latest.live) {
    const { cut } = ctx.journal.read(id);
    if (cut.deadline === Number.MAX_SAFE_INTEGER && !plan.caps?.some((cap) => cap.kind === "daemon-stream")) {
      ctx.scheduleWake(id, cut.deadline);
    }
  }
}

function recordFailure(
  ctx: Context,
  id: string,
  options: { readonly error: unknown; readonly isBackground: boolean },
): void {
  const { error, isBackground } = options;
  const latest = currentRow(ctx, id);
  ctx.rows.save({ ...latest, fault: String(error) });
  if (latest.live) {
    ctx.host.changed(id);
  }
  if (!isBackground) {
    throw error;
  }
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
      recordFailure(ctx, id, { error, isBackground });
    }
  } finally {
    await finishLifetime(ctx, row, deadline);
  }
  return outcome(ctx, currentRow(ctx, id));
}

function resume(ctx: Context, row: Lifetime, isBackground = false): Promise<unknown> {
  const prior = ctx.active.get(row.run);
  if (prior) {
    return prior.result;
  }
  if (row.settled) {
    return Promise.resolve(outcome(ctx, row));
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
    void resume(ctx, row, true).catch((error: unknown) => {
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
  let cancelled = row;
  if (!row.cancelled) {
    cancelled = ctx.rows.cancel(row, ctx.journal);
  }
  ctx.active.get(row.run)?.stop.abort();
  const result = await resume(ctx, cancelled);
  const latest = currentRow(ctx, row.run);
  if (!latest.settled) {
    return resume(ctx, latest);
  }
  return result;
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
    return Promise.resolve(showEndpoint(ctx, row));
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
  const submitted = row;
  return resumeInput(ctx, submitted, command, (updated) => resume(ctx, updated)).then((result) =>
    offerCaller(ctx, submitted, result),
  );
}

function readable(row: Lifetime, journal: Context["journal"], host: Host): boolean {
  try {
    return !row.live || Boolean(journal.read(row.run));
  } catch (error) {
    host.failed(new Error(`Cannot restore program ${row.run}: ${String(error)}`));
    return false;
  }
}

function runCoordinator(store: WorkflowStore, root: string, host: Host): Controller {
  host.signal.throwIfAborted();
  const rows = new Endpoints(store);
  const binding = Promise.withResolvers<ContinueRun>();
  const journal = reactions(store);
  const pending = rows.pending().filter((row) => readable(row, journal, host));
  let scheduleDeferred: ((id: string) => void) | undefined;
  const ctx: Context = {
    recovering: new Set(pending.map((row) => row.run)),
    wake: (id: string) => wake(ctx, id),
    scheduleWake: (id: string, when: number) => scheduleDeadline(ctx, id, when, ctx.wake),
    onDeferredRetirement: (id: string) => scheduleDeferred?.(id),
    continuation: binding.promise,
    openings: new Map(),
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
  const deferred = createDeferredRetirements(ctx);
  scheduleDeferred = (id: string): void => deferred.schedule(id);
  host.signal.addEventListener("abort", () => {
    for (const timer of ctx.timers.values()) {
      clearTimeout(timer);
    }
    ctx.timers.clear();
    releaseDaemonStreams(ctx.rows);
    for (const timer of ctx.renewals.values()) {
      clearInterval(timer);
    }
    ctx.renewals.clear();
  });
  const restoring = new Map<string, Promise<unknown>>();
  for (const row of pending) {
    wake(ctx, row.run);
    const starting = ctx.active.get(row.run);
    if (starting && row.leaseBindings && row.live && isRecoverablePause(ctx, row.run)) {
      const clear = (): void => {
        restoring.delete(row.run);
      };
      restoring.set(row.run, starting.result);
      void starting.result.then(clear, clear);
    }
  }
  deferred.restore();
  return {
    bindAttachments: binding.resolve,
    observe: (run: string, fact: Observation): void => captureObservation(ctx, run, fact),
    submit: (command: Command) =>
      restoring.get(command.id)?.then(() => submit(ctx, command)) ?? submit(ctx, command),
    wake: (id: string) => wake(ctx, id),
  };
}

export { runCoordinator };
