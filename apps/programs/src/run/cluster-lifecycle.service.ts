import { type Capability, type EndpointCapability, SUBPROGRAM_ADAPTER } from "@seatd/program/capabilities";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { capLaunchKey, resolveCapabilityAction, teardownOrder } from "./cluster-order.policy.ts";
import { clusterChecker } from "./cluster-runtime.service.ts";
import { type ClusterRuntimeContext, retireServiceCap } from "./cluster-service.service.ts";
import { retireEndpoint } from "./endpoint.adapter.ts";
import { finalizerAction } from "./finalizer-claim.policy.ts";
import { drainFinalizerStack } from "./finalizer-drain.service.ts";
import { terminatingChecker } from "./finalizer-terminal.service.ts";
import { revokeIsolateScope } from "./isolate-endpoint.adapter.ts";
import { isRetryableRetirementError } from "./late-cleanup.policy.ts";
import { releaseExclusiveLease } from "./lease-fence.adapter.ts";
import type { CapabilityLive, HeldTool, Lifetime, Live } from "./lifetime.types.ts";
import type { Binding, Cut, Journal } from "./reactions.policy.ts";
import type { FinalizerRecord } from "./reactions.types.ts";
import { retireTerminalEndpoint } from "./terminal-endpoint.adapter.ts";
import { endpointSpecFor, resolveCapWorkspace } from "./workspace-target.service.ts";

const DEFAULT_CLEANUP_BUDGET_MS = 10_000;

function cleanupBudgetFor(row: Lifetime): number {
  let maxCleanup = DEFAULT_CLEANUP_BUDGET_MS;
  for (const cap of row.plan.caps ?? []) {
    if (cap.kind !== "daemon-stream" && cap.endpoint !== undefined) {
      maxCleanup = Math.max(maxCleanup, cap.endpoint.cleanupMs);
    }
  }
  return maxCleanup;
}

/**
 * Drains `cut.finalizers` in strict LIFO order using a dedicated cleanup deadline
 * (independent of an expired run deadline). Refuses unknown actions and accepts only
 * known success outcomes.
 */
async function drainClusterFinalizers(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly journal: Journal; readonly primary: Live },
): Promise<void> {
  const { journal, primary } = options;
  const cleanupDeadline = Date.now() + cleanupBudgetFor(row);
  const checker = clusterChecker(ctx, row, primary, { deadlineOverride: cleanupDeadline });
  await drainFinalizerStack({
    run: row.run,
    journal,
    checker: terminatingChecker(checker, row, {
      root: ctx.root,
      signal: ctx.signal,
      deadline: cleanupDeadline,
    }),
    bindingFor(entry: FinalizerRecord): Binding {
      const actionName = finalizerAction(entry);
      const routed = resolveCapabilityAction(row.plan.caps ?? [], actionName);
      if (!routed || routed.capability.kind === "daemon-stream") {
        throw new Error(`Finalizer ${entry.id} references unknown capability action ${actionName}`);
      }
      const live = row.capLives?.[routed.capability.id];
      if (!live) {
        throw new Error(`Capability ${routed.capability.id} is not open`);
      }
      return live.binding;
    },
  });
}

async function retireManagedEndpoint(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly cap: EndpointCapability;
    readonly capLive: CapabilityLive | undefined;
    readonly cleanupMs: number;
  },
): Promise<void> {
  const { cap, capLive, cleanupMs } = options;
  if (cap.kind === "terminal") {
    if (capLive?.kind === "terminal") {
      await retireTerminalEndpoint(ctx.root, capLive, {
        cleanupMs,
        signal: ctx.signal,
      });
    }
    return;
  }
  await retireEndpoint(ctx.root, endpointSpecFor(row, cap), ctx.signal, cleanupMs);
}

type RetirementContext = ClusterRuntimeContext & { exited: ReadonlySet<string> };

/** The one run of the seat that was this tool, when it got one: the owner of its lease. */
function leaseOwner(cap: EndpointCapability, live: CapabilityLive | undefined): HeldTool | undefined {
  if (live !== undefined && "seat" in live) {
    return { tool: cap.id, seat: live.seat, episode: live.episode };
  }
}

function requireCleanRelease(id: string, status: string, isClean: boolean): void {
  if (isClean && status === "quarantined") {
    throw new Error(`Lease for ${id} remains quarantined`);
  }
}

async function retireLeasedEndpoint(
  ctx: RetirementContext,
  row: Lifetime,
  options: { readonly cap: EndpointCapability; readonly isClean: boolean; readonly minCleanupMs?: number },
): Promise<void> {
  const { cap, isClean } = options;
  const cleanupMs = Math.max(cap.endpoint.cleanupMs, options.minCleanupMs ?? 0);
  const lease = row.leaseBindings?.[cap.id];
  const owner = leaseOwner(cap, row.capLives?.[cap.id]);
  const proof = { hasExitProof: cap.kind === "terminal" && ctx.exited.has(cap.id), ...(owner && { owner }) };
  const leaseLimit = { deadline: Date.now() + cleanupMs, signal: ctx.signal };
  let retireFailure: unknown;
  if (lease !== undefined) {
    try {
      const status = await releaseExclusiveLease(ctx.root, lease, {
        shouldReset: false,
        isClean,
        ...proof,
        limit: leaseLimit,
      });
      requireCleanRelease(cap.id, status, isClean);
    } catch (error) {
      retireFailure = error;
    }
  }
  try {
    await retireManagedEndpoint(ctx, row, { cap, capLive: row.capLives?.[cap.id], cleanupMs });
  } catch (error) {
    retireFailure ??= error;
  }
  if (lease !== undefined && isClean && retireFailure === undefined) {
    try {
      const status = await releaseExclusiveLease(ctx.root, lease, {
        shouldReset: true,
        isClean: true,
        ...proof,
        limit: leaseLimit,
      });
      requireCleanRelease(cap.id, status, isClean);
    } catch (error) {
      retireFailure = error;
    }
  }
  if (cap.mode === "exclusive") {
    const workspace = resolveCapWorkspace(cap, row.run);
    ctx.rows.releaseWorkspaceLock(workspace.environmentId, row.run, isClean && retireFailure === undefined);
  }
  if (retireFailure !== undefined) {
    throw retireFailure;
  }
}

async function retireOneCapability(
  ctx: RetirementContext,
  row: Lifetime,
  options: { readonly cap: Capability; readonly isClean: boolean; readonly minCleanupMs?: number },
): Promise<void> {
  const { cap, isClean, minCleanupMs } = options;
  if (cap.kind === "service") {
    retireServiceCap(ctx, row, cap);
    return;
  }
  if (cap.kind === "daemon-stream") {
    return;
  }
  if (cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER) {
    await ctx.subprograms?.closeChildrenOf(row.run, { signal: ctx.signal });
    return;
  }
  if (cap.endpoint.confinement?.provider === "isolate") {
    revokeIsolateScope(capLaunchKey(row.key, cap.id), ctx.broker);
    if (cap.mode === "exclusive") {
      const workspace = resolveCapWorkspace(cap, row.run);
      ctx.rows.releaseWorkspaceLock(workspace.environmentId, row.run, isClean);
    }
    return;
  }
  if (cap.endpoint.confinement?.provider === "wasm-v1") {
    ctx.broker.revoke(capLaunchKey(row.key, cap.id));
  }
  await retireLeasedEndpoint(ctx, row, {
    cap,
    isClean,
    ...(minCleanupMs !== undefined && { minCleanupMs }),
  });
}

/**
 * Retires all capabilities in reverse-dependency `drainOrder` (dependents before providers).
 * Every capability whose retirement failed is added to `unstopped`.
 */
async function retireClusterCapabilities(
  ctx: RetirementContext,
  row: Lifetime,
  options: { readonly isClean: boolean; readonly minCleanupMs?: number; readonly unstopped?: string[] },
): Promise<void> {
  const ordered = teardownOrder(row.plan.caps ?? [], row.plan.clusters);
  let firstError: unknown;

  async function retireNext(index: number): Promise<void> {
    const cap = ordered[index];
    if (cap === undefined) {
      return;
    }
    try {
      // A tool that only ran out of time is retired again, so it says nothing against the tools after it.
      await retireOneCapability(ctx, row, {
        cap,
        isClean: options.isClean && (firstError === undefined || isRetryableRetirementError(firstError)),
        ...(options.minCleanupMs !== undefined && { minCleanupMs: options.minCleanupMs }),
      });
    } catch (error) {
      firstError ??= error;
      options.unstopped?.push(cap.id);
    }
    return await retireNext(index + 1);
  }

  await retireNext(0);
  if (firstError !== undefined) {
    throw firstError;
  }
}

function advanceIsolateLive(
  broker: Broker,
  row: Lifetime,
  updatedLives: Record<string, CapabilityLive>,
  nextEpoch: number,
): void {
  if (row.plan.endpoint?.confinement !== undefined) {
    revokeIsolateScope(row.key, broker, nextEpoch - 1);
  }
  for (const cap of row.plan.caps ?? []) {
    if (cap.kind !== "service" && cap.kind !== "daemon-stream" && cap.endpoint.confinement) {
      revokeIsolateScope(capLaunchKey(row.key, cap.id), broker, nextEpoch - 1);
      const currentLive = updatedLives[cap.id];
      if (currentLive?.kind === "isolate") {
        updatedLives[cap.id] = {
          ...currentLive,
          epoch: nextEpoch,
        };
      }
    }
  }
}

/** Immediately revokes superseded K3 broker grants (<= nextEpoch - 1) and advances isolate epochs.
 * Sums replacements across all keyed scopes so superseding any scope always advances the epoch.
 * Saves the row it advances and returns the current one. */
function fenceSupersededEpoch(rows: Endpoints, row: Lifetime, cut: Cut): Lifetime {
  let replacements = 0;
  for (const scopeState of Object.values(cut.keyedScopes ?? {})) {
    replacements += Math.max(0, scopeState.epoch - 1);
  }
  const nextEpoch = 1 + replacements;
  if (nextEpoch <= (row.activeEpoch ?? 1)) {
    return row;
  }
  const capLives: Record<string, CapabilityLive> = { ...(row.capLives ?? {}) };
  advanceIsolateLive(rows.broker, row, capLives, nextEpoch);
  const fenced = { ...row, activeEpoch: nextEpoch, capLives };
  rows.save(fenced);
  return fenced;
}

export { cleanupBudgetFor, drainClusterFinalizers, fenceSupersededEpoch, retireClusterCapabilities };
