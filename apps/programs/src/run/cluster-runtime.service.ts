import type { Capability, EndpointCapability } from "@seatd/program/capabilities";
import { ensureDirectory } from "../adapters/host-files/confined-path.adapter.ts";
import {
  capLaunchKey,
  deterministicUuidV4,
  isolateLiveOf,
  primaryBindingOf,
  projectContractReceipt,
  resolveCapabilityAction,
  startupOrder,
} from "./cluster-order.policy.ts";
import {
  acquireLeaseIfExclusive,
  type ClusterRuntimeContext,
  openServiceCap,
  openTerminalWithLease,
  serviceCheckerFor,
} from "./cluster-service.service.ts";
import { endpointChecker, openEndpoint, retireEndpoint, type Spec } from "./endpoint.adapter.ts";
import { isolateChecker } from "./isolate-endpoint.adapter.ts";
import { verifyAndRenewLease } from "./lease-fence.adapter.ts";
import { assertEnvironmentAvailable } from "./lease-reset.adapter.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime, Live } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import { terminalChecker } from "./terminal-endpoint.adapter.ts";
import { endpointWithWorkspace, resolveCapWorkspace } from "./workspace-target.service.ts";

const MIN_LEASE_TTL_MS = 1000;

function endpointSpecFor(row: Lifetime, cap: EndpointCapability, deadlineOverride?: number): Spec {
  const workspace = resolveCapWorkspace(cap, row.run);
  return {
    run: row.run,
    key: capLaunchKey(row.key, cap.id),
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
  const existing = row.capLives?.[cap.id];
  const workspace = resolveCapWorkspace(cap, row.run);
  if (workspace.isIsolated) {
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
    return await openServiceCap(ctx, row, cap, deadline);
  }
  if (cap.kind === "daemon-stream") {
    const saved = ctx.rows.readStreamCursor(row.run, cap.id);
    return {
      live: {
        kind: "daemon-stream",
        source: cap.source,
        cursor: saved?.cursor ?? 0,
        ...(saved?.watch !== undefined && { watch: saved.watch }),
        binding: {
          launch: capLaunchKey(row.key, cap.id),
          realm: { run: row.run, id: cap.id, revision: 1 },
          child: cap.id,
          generation: 1,
        },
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
  if (cap.kind === "service" && capLive.kind === "service") {
    return await serviceCheckerFor(ctx, row, cap, { capLive, deadline });
  }
  if (cap.kind === "terminal" && capLive.kind === "terminal") {
    const endpoint = endpointWithWorkspace(cap.endpoint, resolveCapWorkspace(cap, row.run).workspacePath);
    return terminalChecker(
      ctx.root,
      { run: row.run, capId: cap.id, key: row.key, endpoint, deadline },
      { live: capLive, signal: ctx.signal },
    );
  }
  if (cap.kind !== "service" && cap.kind !== "daemon-stream" && capLive.kind === "isolate") {
    const ws = resolveCapWorkspace(cap, row.run);
    return isolateChecker({
      root: ctx.root,
      broker: ctx.broker,
      endpoint: cap.endpoint,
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

function clusterChecker(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  primary: Live,
  options?: { readonly deadlineOverride?: number },
): Checker {
  const caps = row.plan.caps ?? [];
  const capLives = row.capLives ?? {};
  const cache = new Map<string, Checker>();
  const effectiveDeadline = options?.deadlineOverride ?? row.started + row.plan.objective.timeoutMs;

  async function resolveDriver(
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
      // Reconnect only before claiming new work. Neither delivery nor recovery
      // may rebind an unresolved operation, including pre-upgrade claims.
      let live = capLive;
      if (isPreflight) {
        const opened = await openServiceCap(ctx, row, capability, effectiveDeadline, capLive.ticketId);
        live = opened.live;
        ctx.rows.pinServiceLaunch(row.run, request.operation, JSON.stringify(live.binding));
      } else {
        const expected =
          ctx.rows.serviceLaunch(row.run, request.operation) ?? JSON.stringify(capLive.binding);
        const saved = ctx.rows.readServiceEndpoint(capLive.serviceId);
        if (!saved || JSON.stringify(saved.live.binding) !== expected) {
          throw new Error("Shared service operation belongs to a retired provider");
        }
        live = { ...capLive, endpointLive: saved.live, binding: saved.live.binding };
      }
      const checker = await serviceCheckerFor(ctx, row, capability, {
        capLive: live,
        deadline: effectiveDeadline,
      });
      return { capability, checker, binding: live.binding };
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
  }

  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted) {
        return undefined;
      }
      return primary.binding;
    },
    async beforeClaim(request: Request): Promise<void> {
      const { capability } = await resolveDriver(request, true);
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
