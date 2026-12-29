import { type Capability, type EndpointCapability, SUBPROGRAM_ADAPTER } from "@seatd/program/capabilities";
import { ensureDirectory } from "../adapters/host-files/confined-path.adapter.ts";
import {
  capLaunchKey,
  deterministicUuidV4,
  isolateLiveOf,
  primaryBindingOf,
  projectContractReceipt,
  resolveCapabilityAction,
  startupOrder,
  subprogramLiveOf,
} from "./cluster-order.policy.ts";
import {
  acquireLeaseIfExclusive,
  type ClusterRuntimeContext,
  openServiceCap,
  openTerminalWithLease,
} from "./cluster-service.service.ts";
import { resolveService } from "./cluster-service-route.service.ts";
import { endpointChecker, openEndpoint, retireEndpoint, type Spec } from "./endpoint.adapter.ts";
import { isolateChecker } from "./isolate-endpoint.adapter.ts";
import { verifyAndRenewLease } from "./lease-fence.adapter.ts";
import { assertEnvironmentAvailable } from "./lease-reset.adapter.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime, Live } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker, Claim } from "./reactions.service.ts";
import { subprogramChecker } from "./subprogram-endpoint.service.ts";
import { terminalChecker } from "./terminal-endpoint.adapter.ts";
import { endpointWithWorkspace, resolveCapWorkspace } from "./workspace-target.service.ts";

const MIN_LEASE_TTL_MS = 1000;

function endpointSpecFor(row: Lifetime, cap: EndpointCapability, deadlineOverride?: number): Spec {
  const workspace = resolveCapWorkspace(cap, row.run);
  return {
    run: row.run,
    key: capLaunchKey(row.key, cap.id),
    capId: cap.id,
    endpoint: endpointWithWorkspace(cap.endpoint, workspace.workspacePath),
    deadline: deadlineOverride ?? row.started + row.plan.objective.timeoutMs,
  };
}

async function openEndpointCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: EndpointCapability,
  deadline: number,
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  if (cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER) {
    return { live: subprogramLiveOf(row, cap) };
  }
  const existing = row.capLives?.[cap.id];
  const workspace = resolveCapWorkspace(cap, row.run);
  // A pinned module launches from the program root and gets no folder of its own.
  if (workspace.isIsolated && cap.endpoint.confinement?.provider !== "wasm-v1") {
    ensureDirectory(workspace.workspacePath);
  }
  let acquiredLock = false;
  if (cap.mode === "exclusive") {
    ctx.rows.acquireWorkspaceLock(workspace.environmentId, workspace.workspacePath, row.run, cap.id);
    acquiredLock = true;
  }
  try {
    if (cap.mode === "exclusive") {
      await assertEnvironmentAvailable(ctx.root, workspace.environmentId, {
        runId: deterministicUuidV4(["run", row.run]),
        episodeId: deterministicUuidV4(["episode", row.run, cap.id]),
        limit: { deadline, signal: ctx.signal },
      });
    }
    if (cap.kind === "terminal") {
      return await openTerminalWithLease(ctx, row, cap, deadline);
    }
    if (cap.endpoint.confinement?.provider === "isolate") {
      return { live: isolateLiveOf(row, cap, cap.endpoint.confinement.profile) };
    }
    if (
      existing !== undefined &&
      (existing.kind === "pipe-tool" || existing.kind === "pipe-agent" || existing.kind === "transform-wasm")
    ) {
      const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: existing.seat, deadline });
      return { live: existing, ...(lease !== undefined && { lease }) };
    }
    const spec = endpointSpecFor(row, cap);
    const opened = await openEndpoint(ctx.root, spec, ctx.signal);
    const live: CapabilityLive = { ...opened, kind: cap.kind };
    try {
      const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: opened.seat, deadline });
      return { live, ...(lease !== undefined && { lease }) };
    } catch (error) {
      await retireEndpoint(ctx.root, spec, ctx.signal).catch((retireError: unknown) => {
        throw new AggregateError([error, retireError], "Failed to acquire lease and roll back endpoint");
      });
      throw error;
    }
  } catch (error) {
    if (acquiredLock) {
      const isCleanRollback = !(error instanceof AggregateError);
      ctx.rows.releaseWorkspaceLock(workspace.environmentId, row.run, isCleanRollback);
    }
    throw error;
  }
}

async function openOneCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: Capability,
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  const deadline = row.started + row.plan.objective.timeoutMs;
  if (cap.kind === "service") {
    return await openServiceCap(ctx, row, cap, { deadline });
  }
  if (cap.kind === "daemon-stream") {
    const saved = ctx.rows.readStreamCursor(row.run, cap.id);
    const realm = { run: row.run, id: cap.id, revision: 1 };
    const binding = { launch: capLaunchKey(row.key, cap.id), realm, child: cap.id, generation: 1 };
    return {
      live: {
        kind: "daemon-stream",
        source: cap.source,
        cursor: saved?.cursor ?? 0,
        ...(saved?.watch !== undefined && { watch: saved.watch }),
        binding,
      },
    };
  }
  return await openEndpointCap(ctx, row, cap, deadline);
}

/** Opens all capabilities in `dependsOn` startup order and binds the run into the journal. */
async function openClusterCapabilities(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
): Promise<{
  readonly primary: Live;
  readonly capLives: Readonly<Record<string, CapabilityLive>>;
  readonly leaseBindings: Readonly<Record<string, LeaseFenceRecord>>;
}> {
  const ordered = startupOrder(row.plan.caps ?? []);
  const capLives: Record<string, CapabilityLive> = { ...(row.capLives ?? {}) };
  const leaseBindings: Record<string, LeaseFenceRecord> = { ...(row.leaseBindings ?? {}) };

  async function openNext(index: number): Promise<void> {
    const cap = ordered[index];
    if (cap === undefined) {
      return;
    }
    ctx.signal.throwIfAborted();
    const opened = await openOneCapability(ctx, { ...row, capLives, leaseBindings }, cap);
    capLives[cap.id] = opened.live;
    if (opened.lease !== undefined) {
      leaseBindings[cap.id] = opened.lease;
    }
    ctx.rows.save({
      ...row,
      ...ctx.rows.read(row.run),
      capLives: { ...capLives },
      ...(Object.keys(leaseBindings).length > 0 && { leaseBindings: { ...leaseBindings } }),
    });
    return await openNext(index + 1);
  }

  await openNext(0);
  return { primary: primaryBindingOf(row, capLives), capLives, leaseBindings };
}

async function checkerForCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: Capability,
  options: { readonly capLive: CapabilityLive; readonly deadline: number },
): Promise<Checker> {
  const { capLive, deadline } = options;
  if (cap.kind === "terminal" && capLive.kind === "terminal") {
    const endpoint = endpointWithWorkspace(cap.endpoint, resolveCapWorkspace(cap, row.run).workspacePath);
    return terminalChecker(
      ctx.root,
      { run: row.run, capId: cap.id, key: row.key, endpoint, deadline },
      { live: capLive, signal: ctx.signal },
    );
  }
  if (cap.kind !== "service" && cap.kind !== "daemon-stream" && capLive.kind === "subprogram") {
    return subprogramChecker(ctx, row, { live: capLive });
  }
  if (cap.kind !== "service" && cap.kind !== "daemon-stream" && capLive.kind === "isolate") {
    const ws = resolveCapWorkspace(cap, row.run);
    return isolateChecker({
      root: ctx.root,
      broker: ctx.broker,
      endpoint: cap.endpoint,
      capId: cap.id,
      live: capLive,
      deadline,
      signal: ctx.signal,
      ...(ws.isIsolated && { isolatedWorkspace: ws.workspacePath }),
    });
  }
  if (
    cap.kind !== "service" &&
    cap.kind !== "daemon-stream" &&
    (capLive.kind === "pipe-tool" || capLive.kind === "pipe-agent" || capLive.kind === "transform-wasm")
  ) {
    return await endpointChecker(ctx.root, endpointSpecFor(row, cap, deadline), capLive, ctx.signal);
  }
  throw new Error(`Capability ${cap.id} (${cap.kind}) cannot execute actions`);
}

interface Driver {
  capability: Capability;
  checker: Checker;
  binding: Binding;
}
function driverFor(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  effectiveDeadline: number,
): (request: Request, isPreflight?: boolean) => Promise<Driver> {
  const caps = row.plan.caps ?? [];
  const capLives = row.capLives ?? {};
  const cache = new Map<string, Checker>();

  return async function resolveDriver(
    request: Request,
    isPreflight = false,
  ): Promise<{ readonly capability: Capability; readonly checker: Checker; readonly binding: Binding }> {
    const routed = resolveCapabilityAction(caps, request.action);
    if (routed === undefined) {
      throw new Error(`No capability owns action ${request.action}`);
    }
    const capLive = capLives[routed.capability.id];
    if (capLive === undefined) {
      throw new Error(`Capability ${routed.capability.id} is not open`);
    }
    const { capability } = routed;
    if (capability.kind === "service" && capLive.kind === "service") {
      return resolveService(ctx, row, { capability, capLive, request, isPreflight, effectiveDeadline });
    }
    let checker = cache.get(routed.capability.id);
    if (checker === undefined) {
      checker = await checkerForCapability(ctx, row, routed.capability, {
        capLive,
        deadline: effectiveDeadline,
      });
      cache.set(routed.capability.id, checker);
    }
    return { capability: routed.capability, checker, binding: capLive.binding };
  };
}
function clusterChecker(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  primary: Live,
  options?: { readonly deadlineOverride?: number },
): Checker {
  const effectiveDeadline = options?.deadlineOverride ?? row.started + row.plan.objective.timeoutMs;
  const resolveDriver = driverFor(ctx, row, effectiveDeadline);
  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted) {
        return undefined;
      }
      return primary.binding;
    },
    async beforeClaim(request: Request): Promise<Claim | undefined> {
      const { capability, binding, checker } = await resolveDriver(request, true);
      const lease = row.leaseBindings?.[capability.id];
      // A successful close can end the leased process before its exit receipt is read.
      // The read is fenced by the original episode; it cannot address a replacement.
      const isExitRead = capability.kind === "terminal" && request.action.endsWith(".waitExit");
      if (lease !== undefined && !isExitRead) {
        await verifyAndRenewLease(ctx.root, lease, {
          ttlMs: Math.max(MIN_LEASE_TTL_MS, effectiveDeadline - Date.now()),
          limit: { deadline: effectiveDeadline, signal: ctx.signal },
        });
      }
      if (capability.kind === "service") {
        return { serviceLaunch: binding };
      }
      return checker.beforeClaim?.({ ...request, binding });
    },
    async send(request: Request): Promise<Receipt | undefined> {
      const { checker, binding } = await resolveDriver(request);
      const reply = await checker.send({ ...request, binding });
      if (reply !== undefined) {
        return projectContractReceipt(row, request, reply);
      }
      return undefined;
    },
    async lookup(request: Request, mode?: "recorded"): Promise<Receipt | undefined> {
      const { checker, binding } = await resolveDriver(request);
      const reply = await checker.lookup({ ...request, binding }, mode);
      if (reply !== undefined) {
        return projectContractReceipt(row, request, reply);
      }
      return undefined;
    },
  };
}

export { clusterChecker, openClusterCapabilities };
