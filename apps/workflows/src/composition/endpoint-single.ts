import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { reactions } from "../adapters/sqlite/reactions.sqlite.ts";
import { fenceSupersededEpoch } from "../run/cluster-lifecycle.service.ts";
import {
  endpointChecker,
  type Live,
  openEndpoint,
  retireEndpoint,
  type Spec,
} from "../run/endpoint.adapter.ts";
import { isolateChecker, revokeIsolateScope } from "../run/isolate-endpoint.adapter.ts";
import type { Cut, Journal } from "../run/reactions.policy.ts";
import { progress } from "../run/reactions.service.ts";
import type { FinalizerRecord } from "../run/reactions.types.ts";
import { digest } from "../run/values.policy.ts";

const SEAT_LENGTH = 16;

interface SingleDriveContext {
  readonly root: string;
  readonly rows: Endpoints;
  readonly journal: ReturnType<typeof reactions>;
  readonly host: { changed(run: string): void };
}

function guardedJournal(journal: Journal, signal: AbortSignal): Journal {
  return {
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
    const { profile } = spec.endpoint.confinement;
    const epoch = ctx.rows.read(spec.run)?.activeEpoch ?? 1;
    return isolateChecker({
      root: ctx.root,
      broker: ctx.rows.broker,
      endpoint: spec.endpoint,
      live: {
        kind: "isolate",
        launchKey: spec.key,
        profile,
        epoch,
        binding: { ...live.binding, generation: epoch },
      },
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
  const { plan } = row;
  if (!plan.endpoint) {
    return;
  }
  const { live, signal } = options;
  const cleanupSpec: Spec = {
    run: row.run,
    key: row.key,
    endpoint: plan.endpoint,
    deadline: Date.now() + plan.endpoint.cleanupMs,
  };
  const journal = guardedJournal(ctx.journal, signal);

  async function drainTop(): Promise<void> {
    const { revision, cut } = journal.read(row.run);
    const draining = (cut.finalizers ?? []).filter((entry: FinalizerRecord) => entry.status === "draining");
    const top = draining.at(-1);
    if (top === undefined) {
      return;
    }
    const checker = await checkerForSingle(ctx, cleanupSpec, live, signal);
    const payload = JSON.stringify({
      subject: row.subject,
      ...(top.arguments !== undefined && { arguments: top.arguments }),
    });
    const receipt = await checker.send({
      run: row.run,
      operation: JSON.stringify(["onExit", top.id, top.epoch]),
      binding: live.binding,
      action: top.action,
      payload,
      fingerprint: digest([payload]),
      inputVersion: 1,
      family: top.action,
    });
    if (receipt === undefined || receipt.outcome === "check.failed" || receipt.outcome === "check.unknown") {
      throw new Error(`Finalizer ${top.id} (${top.action}) did not succeed`);
    }
    journal.commit(row.run, revision, { input: { kind: "drainFinalizer", id: top.id }, at: Date.now() });
    return await drainTop();
  }

  await drainTop();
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
  const existingRow = ctx.rows.read(run);
  if (existingRow !== undefined) {
    const fenced = fenceSupersededEpoch(ctx.rows.broker, existingRow, cut);
    if (fenced.epoch !== (existingRow.activeEpoch ?? 1)) {
      ctx.rows.save({ ...existingRow, activeEpoch: fenced.epoch });
    }
  }
  if ((cut.finalizers ?? []).some((entry) => entry.status === "draining")) {
    const row = ctx.rows.read(run);
    if (row !== undefined) {
      await drainSingleFinalizers(ctx, row, { live, signal });
    }
  }
  if (cut.phase === "closed" || cut.phase === "waiting" || cut.phase === "choosing") {
    return;
  }
  if (spec.endpoint.confinement?.provider === "wasm-v1" && cut.phase === "sent" && cut.request) {
    const receipt = ctx.rows.broker.proof(spec.key, cut.request);
    if (receipt) {
      ctx.journal.commit(run, ctx.journal.read(run).revision, {
        input: { kind: "receipt", receipt },
        at: Date.now(),
      });
      return advanceSingle(ctx, spec, live, signal);
    }
  }
  const checker = await checkerForSingle(ctx, spec, live, signal);
  await progress(guardedJournal(ctx.journal, signal), run, { checker, now: Date.now });
  return advanceSingle(ctx, spec, live, signal);
}

async function driveSingle(
  ctx: SingleDriveContext,
  spec: Spec,
  options: { readonly row: Lifetime; readonly signal: AbortSignal },
): Promise<void> {
  const { row, signal } = options;
  if (row.cancelled) {
    return;
  }
  if (row.live) {
    return advanceSingle(ctx, spec, row.live, signal);
  }
  if (Date.now() >= spec.deadline) {
    return;
  }
  let live: Live;
  if (spec.endpoint.confinement?.provider === "isolate") {
    const realm = { run: spec.run, id: spec.endpoint.template.id, revision: 1 };
    live = {
      binding: { launch: spec.key, realm, child: spec.endpoint.template.id, generation: 1 },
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
  return advanceSingle(ctx, spec, live, signal);
}

async function settleSingle(
  ctx: SingleDriveContext,
  row: Lifetime,
  options: { readonly deadline: number; readonly signal: AbortSignal },
): Promise<unknown> {
  const { run, key, plan } = row;
  if (!plan.endpoint) {
    return undefined;
  }
  let finalizerError: unknown;
  if (row.live !== undefined) {
    try {
      await drainSingleFinalizers(ctx, row, { live: row.live, signal: options.signal });
    } catch (error) {
      finalizerError = error;
    }
  }
  if (plan.endpoint.confinement) {
    revokeIsolateScope(key, ctx.rows.broker);
    ctx.rows.broker.revoke(key);
  }
  if (plan.endpoint.confinement?.provider !== "isolate") {
    await retireEndpoint(
      ctx.root,
      { run, key, endpoint: plan.endpoint, deadline: options.deadline },
      options.signal,
    );
  }
  return finalizerError;
}

function isReadyToRetire(journal: Journal, deadline: number, row: Lifetime): boolean {
  if (row.cancelled) {
    return true;
  }
  if (row.live) {
    return journal.read(row.run).cut.phase === "closed";
  }
  return Date.now() >= deadline;
}

export { driveSingle, guardedJournal, isReadyToRetire, settleSingle };
