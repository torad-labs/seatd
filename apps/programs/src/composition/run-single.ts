import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import { capBinding, deterministicUuidV4 } from "../run/cluster-order.policy.ts";
import { endpointChecker, openEndpoint, retireEndpoint, type Spec } from "../run/endpoint.adapter.ts";
import { sleepUntilOrAbort } from "../run/endpoint-wait.adapter.ts";
import { drainFinalizerStack } from "../run/finalizer-drain.service.ts";
import { isolateChecker, revokeIsolateScope } from "../run/isolate-endpoint.adapter.ts";
import { assertEnvironmentAvailable } from "../run/lease-reset.adapter.ts";
import type { Live } from "../run/lifetime.types.ts";
import type { Admission, Binding, Cut, Journal } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { callerTurn } from "./managed-caller.ts";
import { type PolicyRunnerRuntime, stepActivePolicies } from "./policy-runner.ts";
import type { ContinueRun } from "./run-host.types.ts";

const SEAT_LENGTH = 16;
interface SingleDriveContext {
  readonly continuation?: Promise<ContinueRun>;
  readonly policyRunner?: PolicyRunnerRuntime;
  readonly root: string;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  readonly host: { readonly signal?: AbortSignal; changed(run: string): void };
  scheduleWake?(run: string, deadline: number): void;
}
function guardedJournal(journal: Journal, signal: AbortSignal): Journal {
  return {
    admission(run: string): Admission {
      signal.throwIfAborted();
      return journal.admission(run);
    },
    read(run: string): { revision: number; cut: Cut } {
      signal.throwIfAborted();
      return journal.read(run);
    },
    commit(run: string, revision: number, options: Parameters<Journal["commit"]>[2]): Cut | undefined {
      signal.throwIfAborted();
      return journal.commit(run, revision, options);
    },
  };
}
async function checkerForSingle(
  ctx: SingleDriveContext,
  spec: Spec,
  live: Live,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof endpointChecker>>> {
  if (spec.endpoint.confinement?.provider === "isolate") {
    const epoch = ctx.rows.read(spec.run)?.activeEpoch ?? 1;
    const { profile } = spec.endpoint.confinement;
    return isolateChecker({
      root: ctx.root,
      broker: ctx.rows.broker,
      endpoint: spec.endpoint,
      live: { kind: "isolate", launchKey: spec.key, profile, epoch, binding: live.binding },
      deadline: spec.deadline,
      signal,
    });
  }
  return await endpointChecker(ctx.root, spec, live, signal);
}
async function drainSingleFinalizers(
  ctx: SingleDriveContext,
  row: Lifetime,
  options: { readonly live: Live; readonly signal: AbortSignal },
): Promise<void> {
  const { endpoint } = row.plan;
  if (!(endpoint && ctx.journal.read(row.run).cut.finalizers?.some((entry) => entry.status === "draining"))) {
    return;
  }
  const { live, signal } = options;
  const spec = { run: row.run, key: row.key, endpoint, deadline: Date.now() + endpoint.cleanupMs };
  const checker = await checkerForSingle(ctx, spec, live, signal);
  const journal = guardedJournal(ctx.journal, signal);
  await drainFinalizerStack({ run: row.run, journal, checker, bindingFor: (): Binding => live.binding });
}
async function syncSingleEpochAndFinalizers(
  ctx: SingleDriveContext,
  run: string,
  cut: Cut,
  options: { readonly live: Live; readonly signal: AbortSignal },
): Promise<void> {
  const existingRow = ctx.rows.read(run);
  if (existingRow === undefined) {
    return;
  }
  const row = fenceSupersededEpoch(ctx.rows, existingRow, cut);
  if (cut.phase !== "closed" && (cut.finalizers ?? []).some((entry) => entry.status === "draining")) {
    await drainSingleFinalizers(ctx, row, options);
  }
}
function commitWasmProof(ctx: SingleDriveContext, spec: Spec, cut: Cut): boolean {
  if (spec.endpoint.confinement?.provider === "wasm-v1" && cut.phase === "sent" && cut.request) {
    const receipt = ctx.rows.broker.proof(spec.key, cut.request);
    if (receipt) {
      const { revision } = ctx.journal.read(spec.run);
      ctx.journal.commit(spec.run, revision, { input: { kind: "receipt", receipt }, at: Date.now() });
      return true;
    }
  }
  return false;
}

async function advanceSingle(
  ctx: SingleDriveContext,
  spec: Spec,
  live: Live,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const { run } = spec;
  ctx.host.changed(run);
  const { cut } = ctx.journal.read(run);
  await syncSingleEpochAndFinalizers(ctx, run, cut, { live, signal });
  const invoke = { deadline: Math.min(spec.deadline, cut.deadline), signal };
  if (
    await stepActivePolicies(ctx.policyRunner, run, {
      cut,
      invoke,
      onCommitted: (id: string): void => ctx.host.changed(id),
    })
  ) {
    return advanceSingle(ctx, spec, live, signal);
  }
  if (cut.phase === "choosing" || cut.phase === "closed" || cut.phase === "waiting") {
    if (cut.phase === "waiting") {
      ctx.scheduleWake?.(run, spec.deadline);
    }
    return;
  }
  if (cut.request && callerTurn(ctx.journal.admission(run).plan, cut)) {
    return;
  }
  if (cut.request?.attachment && (cut.phase === "committed" || cut.phase === "sent")) {
    if (!ctx.continuation) {
      throw new Error("Missing attachment controller");
    }
    const continuation = await ctx.continuation;
    signal.throwIfAborted();
    return continuation(cut.request).then(() => {
      if (ctx.journal.read(run).cut.phase !== "sent") {
        return advanceSingle(ctx, spec, live, signal);
      }
    });
  }
  if (commitWasmProof(ctx, spec, cut)) {
    return advanceSingle(ctx, spec, live, signal);
  }
  const checker = await checkerForSingle(ctx, spec, live, signal);
  await progress(guardedJournal(ctx.journal, signal), run, {
    checker,
    now: Date.now,
    evidence: guardedJournal(ctx.journal, ctx.host.signal ?? signal),
    waitUntil: (targetMs: number): Promise<void> =>
      sleepUntilOrAbort(Math.min(targetMs, cut.deadline), signal),
  });
  return advanceSingle(ctx, spec, live, signal);
}

function isExclusiveSharedSingle(row: Lifetime, endpoint: Spec["endpoint"]): boolean {
  return (
    endpoint.template.workspace === "shared" &&
    row.ticket === undefined &&
    !row.run.startsWith("child:") &&
    !row.run.startsWith("batch:")
  );
}

async function driveSingle(
  ctx: SingleDriveContext,
  spec: Spec,
  options: { readonly row: Lifetime; readonly signal: AbortSignal },
): Promise<void> {
  const { row, signal } = options;
  if (row.cancelled || (!row.live && Date.now() >= spec.deadline)) {
    return;
  }
  if (row.live) {
    return advanceSingle(ctx, spec, row.live, signal);
  }
  const isShared = isExclusiveSharedSingle(row, spec.endpoint);
  const workspace = canonicalWorkspace(spec.endpoint.template.cwd);
  if (isShared) {
    ctx.rows.acquireWorkspaceLock(
      workspace.environmentId,
      workspace.workspacePath,
      spec.run,
      spec.endpoint.template.id,
    );
  }
  let live: Live;
  try {
    if (isShared) {
      await assertEnvironmentAvailable(ctx.root, workspace.environmentId, {
        runId: deterministicUuidV4(["run", spec.run]),
        episodeId: deterministicUuidV4(["episode", spec.run, spec.endpoint.template.id]),
        limit: { deadline: spec.deadline, signal },
      });
    }
    if (spec.endpoint.confinement?.provider === "isolate") {
      live = {
        binding: capBinding(spec.run, spec.endpoint.template.id, spec.key),
        source: `isolate:${spec.key}`,
        child: 1,
        attempt: 1,
        episode: "seat_1",
        seat: spec.key.slice(0, SEAT_LENGTH),
      };
    } else {
      live = await openEndpoint(ctx.root, spec, signal);
    }
    signal.throwIfAborted();
    ctx.rows.bind(row, live, ctx.journal);
  } catch (error) {
    if (isShared && ctx.rows.read(spec.run)?.live === undefined) {
      ctx.rows.releaseWorkspaceLock(workspace.environmentId, spec.run, true);
    }
    throw error;
  }
  return advanceSingle(ctx, spec, live, signal);
}

interface SettleSingleOptions {
  readonly deadline: number;
  readonly signal: AbortSignal;
  readonly isClean: boolean;
  readonly minCleanupMs?: number;
  readonly isRecovery?: true;
}

async function settleSingle(
  ctx: SingleDriveContext,
  row: Lifetime,
  options: SettleSingleOptions,
): Promise<unknown> {
  const { run, key, plan } = row;
  if (!plan.endpoint) {
    return undefined;
  }
  let finalizerError: unknown;
  if (row.live !== undefined && options.isRecovery !== true) {
    try {
      await drainSingleFinalizers(ctx, row, { live: row.live, signal: options.signal });
    } catch (error) {
      finalizerError = error;
    }
  }
  options.signal.throwIfAborted();
  if (plan.endpoint.confinement) {
    revokeIsolateScope(key, ctx.rows.broker);
    ctx.rows.broker.revoke(key);
  }
  let retireFailure: unknown;
  if (plan.endpoint.confinement?.provider !== "isolate") {
    const cleanupMs = Math.max(plan.endpoint.cleanupMs, options.minCleanupMs ?? 0);
    const spec = { run, key, endpoint: plan.endpoint, deadline: options.deadline };
    try {
      await retireEndpoint(ctx.root, spec, options.signal, cleanupMs);
    } catch (error) {
      retireFailure = error;
    }
  }
  if (isExclusiveSharedSingle(row, plan.endpoint)) {
    const clean = options.isClean && finalizerError === undefined && retireFailure === undefined;
    ctx.rows.releaseWorkspaceLock(canonicalWorkspace(plan.endpoint.template.cwd).environmentId, run, clean);
  }
  if (retireFailure !== undefined) {
    throw retireFailure;
  }
  return finalizerError;
}

function isReadyToRetire(journal: Journal, deadline: number, row: Lifetime): boolean {
  if (row.cancelled || row.fault !== undefined) {
    return true;
  }
  if (row.live) {
    return journal.read(row.run).cut.phase === "closed";
  }
  return Date.now() >= deadline;
}

export {
  checkerForSingle,
  driveSingle,
  guardedJournal,
  isExclusiveSharedSingle,
  isReadyToRetire,
  settleSingle,
};
