import { isDirectIsolateEndpoint } from "@seatd/program/capabilities";
import type { Endpoints, Lifetime } from "../adapters/sqlite/endpoints.sqlite.ts";
import type { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import type { Spec } from "../run/endpoint.adapter.ts";
import { retireEndpoint } from "../run/endpoint-settled.adapter.ts";
import { revokeIsolateScope } from "../run/isolate-endpoint.adapter.ts";
import type { Live } from "../run/lifetime.types.ts";
import type { Journal } from "../run/reactions.policy.ts";
import { canonicalWorkspace } from "../run/workspace-target.service.ts";

interface SingleSettleContext {
  readonly root: string;
  readonly rows: Endpoints;
  readonly journal: ReactionStore;
  drainFinalizers(
    row: Lifetime,
    options: { readonly live: Live; readonly signal: AbortSignal },
  ): Promise<void>;
}

function isExclusiveSharedSingle(row: Lifetime, endpoint: Spec["endpoint"]): boolean {
  return (
    endpoint.template.workspace === "shared" &&
    row.ticket === undefined &&
    !row.run.startsWith("child:") &&
    !row.run.startsWith("batch:")
  );
}

async function settleSingleRun(
  ctx: SingleSettleContext,
  row: Lifetime,
  options: {
    readonly deadline: number;
    readonly signal: AbortSignal;
    readonly isClean: boolean;
    readonly minCleanupMs?: number;
    readonly isRecovery?: true;
  },
): Promise<unknown> {
  const { run, key, plan } = row;
  if (!plan.endpoint) {
    return undefined;
  }
  let finalizerError: unknown;
  if (row.live !== undefined && options.isRecovery !== true) {
    try {
      await ctx.drainFinalizers(row, { live: row.live, signal: options.signal });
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
  if (!isDirectIsolateEndpoint(plan.endpoint)) {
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

export { isExclusiveSharedSingle, isReadyToRetire, settleSingleRun };
