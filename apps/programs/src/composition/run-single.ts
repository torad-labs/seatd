import { isDirectIsolateEndpoint } from "@seatd/program/capabilities";
import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import { capBinding, deterministicUuidV4 } from "../run/cluster-order.policy.ts";
import { endpointChecker, openEndpoint, type Spec } from "../run/endpoint.adapter.ts";
import { sleepUntilOrAbort } from "../run/endpoint-wait.adapter.ts";
import { drainFinalizerStack } from "../run/finalizer-drain.service.ts";
import { isolateChecker } from "../run/isolate-endpoint.adapter.ts";
import { assertEnvironmentAvailable } from "../run/lease-reset.adapter.ts";
import type { Live } from "../run/lifetime.types.ts";
import type { Admission, Binding, Cut, Journal } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";
import { callerTurn } from "./managed-caller.ts";
import { type PolicyRunnerRuntime, stepActivePolicies } from "./policy-runner.ts";
import type { ContinueRun } from "./run-host.types.ts";
import {
  isExclusiveSharedSingle as checkExclusiveSharedSingle,
  isReadyToRetire as checkReadyToRetire,
  settleSingleRun,
} from "./run-single-settle.ts";
import { waitPendingSingleTimer } from "./run-timers.ts";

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
    commit(run: string, revision: number, opts: Parameters<Journal["commit"]>[2]): Cut | undefined {
      signal.throwIfAborted();
      return journal.commit(run, revision, opts);
    },
  };
}

async function checkerForSingle(
  ctx: SingleDriveContext,
  spec: Spec,
  live: Live,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof endpointChecker>>> {
  if (isDirectIsolateEndpoint(spec.endpoint)) {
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

async function continueSingleAttachment(
  ctx: SingleDriveContext,
  run: string,
  options: { readonly request: NonNullable<Cut["request"]>; readonly signal: AbortSignal },
): Promise<boolean> {
  if (!ctx.continuation) {
    throw new Error("Missing attachment controller");
  }
  const continuation = await ctx.continuation;
  options.signal.throwIfAborted();
  return continuation(options.request).then((): boolean => ctx.journal.read(run).cut.phase !== "sent");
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
  if (cut.phase === "choosing" || cut.phase === "closed") {
    return;
  }
  if (cut.phase === "waiting") {
    if (await waitPendingSingleTimer(ctx.journal, run, { cut, specDeadline: spec.deadline, signal })) {
      return advanceSingle(ctx, spec, live, signal);
    }
    ctx.scheduleWake?.(run, spec.deadline);
    return;
  }
  if (cut.request && callerTurn(ctx.journal.admission(run).plan, cut)) {
    return;
  }
  if (cut.request?.attachment && (cut.phase === "committed" || cut.phase === "sent")) {
    if (await continueSingleAttachment(ctx, run, { request: cut.request, signal })) {
      return advanceSingle(ctx, spec, live, signal);
    }
    return;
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
  const isShared = checkExclusiveSharedSingle(row, spec.endpoint);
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
    if (isDirectIsolateEndpoint(spec.endpoint)) {
      const binding = capBinding(spec.run, spec.endpoint.template.id, spec.key);
      live = {
        binding,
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

async function settleSingle(
  ctx: SingleDriveContext,
  row: Lifetime,
  options: Parameters<typeof settleSingleRun>[2],
): Promise<unknown> {
  return await settleSingleRun(
    {
      root: ctx.root,
      rows: ctx.rows,
      journal: ctx.journal,
      drainFinalizers: (targetRow: Lifetime, drainOpts: { live: Live; signal: AbortSignal }): Promise<void> =>
        drainSingleFinalizers(ctx, targetRow, drainOpts),
    },
    row,
    options,
  );
}

const isExclusiveSharedSingle: typeof checkExclusiveSharedSingle = checkExclusiveSharedSingle;
const isReadyToRetire: typeof checkReadyToRetire = checkReadyToRetire;

export {
  checkerForSingle,
  driveSingle,
  guardedJournal,
  isExclusiveSharedSingle,
  isReadyToRetire,
  settleSingle,
};
