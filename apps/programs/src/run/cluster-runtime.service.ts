import type { Capability } from "@seatd/program/capabilities";
import { primaryBindingOf, resolveCapabilityAction, startupOrder } from "./cluster-order.policy.ts";
import { runServiceAware, type ServiceDriver } from "./cluster-provider-recovery.service.ts";
import { openOneCapability } from "./cluster-runtime-open.service.ts";
import { nonStdioActionTimeoutOf } from "./cluster-runtime-timeout.policy.ts";
import { type ClusterRuntimeContext, retireServiceCap } from "./cluster-service.service.ts";
import { resolveService } from "./cluster-service-route.service.ts";
import { endpointChecker } from "./endpoint.adapter.ts";
import { isolateChecker } from "./isolate-endpoint.adapter.ts";
import { verifyAndRenewLease } from "./lease-fence.adapter.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime, Live } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker, Claim } from "./reactions.service.ts";
import { subprogramChecker } from "./subprogram-endpoint.service.ts";
import { terminalChecker } from "./terminal-endpoint.adapter.ts";
import { endpointSpecFor, endpointWithWorkspace, resolveCapWorkspace } from "./workspace-target.service.ts";

const MIN_LEASE_TTL_MS = 1000;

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
    const opened = await openOneCapability(ctx, { ...row, capLives, leaseBindings }, { cap });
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

function driverFor(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  effectiveDeadline: number,
): (request: Request, isPreflight?: boolean) => Promise<ServiceDriver> {
  const caps = row.plan.caps ?? [];
  const capLives = row.capLives ?? {};
  const cache = new Map<string, Checker>();

  return async function resolveDriver(request: Request, isPreflight = false): Promise<ServiceDriver> {
    const routed = resolveCapabilityAction(caps, request.action);
    if (routed === undefined) {
      throw new Error(`No capability owns action ${request.action}`);
    }
    const capLive = capLives[routed.capability.id];
    if (capLive === undefined) {
      throw new Error(`Capability ${routed.capability.id} is not open`);
    }
    const { capability } = routed;
    let actionTimeoutMs: number | undefined;
    if (!isPreflight) {
      actionTimeoutMs = nonStdioActionTimeoutOf(routed);
    }
    let requestDeadline = effectiveDeadline;
    if (actionTimeoutMs !== undefined) {
      requestDeadline = Math.min(effectiveDeadline, Date.now() + actionTimeoutMs);
    }
    if (capability.kind === "service" && capLive.kind === "service") {
      return resolveService(ctx, row, {
        capability,
        capLive,
        request,
        isPreflight,
        effectiveDeadline: requestDeadline,
      });
    }
    if (actionTimeoutMs !== undefined) {
      const timedChecker = await checkerForCapability(ctx, row, routed.capability, {
        capLive,
        deadline: requestDeadline,
      });
      return { capability: routed.capability, checker: timedChecker, binding: capLive.binding };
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

function scheduleServiceRetire(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  capability: Extract<Capability, { kind: "service" }>,
): () => void {
  const timer = setTimeout(() => {
    if (!ctx.signal.aborted) {
      retireServiceCap(ctx, row, capability);
    }
  }, 0);
  return (): void => {
    clearTimeout(timer);
  };
}

async function preflightClaim(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly request: Request;
    readonly driver: ServiceDriver;
    readonly effectiveDeadline: number;
    armServiceRetire(cap: Extract<Capability, { kind: "service" }>): void;
  },
): Promise<Claim | undefined> {
  const { request, driver, effectiveDeadline, armServiceRetire } = options;
  const { capability, binding, checker } = driver;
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
    if (capability.lease === "request") {
      armServiceRetire(capability);
    }
    return { serviceLaunch: binding };
  }
  return checker.beforeClaim?.({ ...request, binding });
}

function clusterChecker(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  primary: Live,
  options?: { readonly deadlineOverride?: number },
): Checker {
  const effectiveDeadline = options?.deadlineOverride ?? row.started + row.plan.objective.timeoutMs;
  const resolveDriver = driverFor(ctx, row, effectiveDeadline);
  let clearPendingServiceClaim: (() => void) | undefined;

  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted) {
        return undefined;
      }
      return primary.binding;
    },
    async beforeClaim(request: Request): Promise<Claim | undefined> {
      const driver = await resolveDriver(request, true);
      return await preflightClaim(ctx, row, {
        request,
        driver,
        effectiveDeadline,
        armServiceRetire: (cap: Extract<Capability, { kind: "service" }>): void => {
          clearPendingServiceClaim?.();
          clearPendingServiceClaim = scheduleServiceRetire(ctx, row, cap);
        },
      });
    },
    async send(request: Request): Promise<Receipt | undefined> {
      clearPendingServiceClaim?.();
      clearPendingServiceClaim = undefined;
      return await runServiceAware(ctx, row, {
        request,
        resolveDriver,
        runWithDriver: ({ checker, binding }: ServiceDriver): Promise<Receipt | undefined> =>
          checker.send({ ...request, binding }),
        policy: { canCatchTimeout: true, canCatchProviderLost: true, effectiveDeadline },
      });
    },
    async lookup(request: Request, mode?: "recorded"): Promise<Receipt | undefined> {
      return await runServiceAware(ctx, row, {
        request,
        resolveDriver,
        runWithDriver: ({ checker, binding }: ServiceDriver): Promise<Receipt | undefined> =>
          checker.lookup({ ...request, binding }, mode),
        policy: { canCatchTimeout: false, canCatchProviderLost: mode !== "recorded", effectiveDeadline },
      });
    },
  };
}

export { clusterChecker, driverFor, MIN_LEASE_TTL_MS, openClusterCapabilities };
