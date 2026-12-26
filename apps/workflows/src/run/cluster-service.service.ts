import { normalizeAbsolutePath } from "@seatd/host/confinement.port";
import type { EndpointCapability, ServiceCapability } from "@seatd/workflow/capabilities";
import { canonicalWorkspacePath } from "../adapters/host-files/confined-path.adapter.ts";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { capLaunchKey, deterministicUuidV4 } from "./cluster-order.policy.ts";
import { endpointChecker, openEndpoint, retireEndpoint, type Spec } from "./endpoint.adapter.ts";
import { acquireExclusiveLease, verifyAndRenewLease } from "./lease-fence.adapter.ts";
import type { CapabilityLive, IsolateLive, LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import type { ServicePool } from "./service-pool.service.ts";
import { openTerminalEndpoint, retireTerminalEndpoint } from "./terminal-endpoint.adapter.ts";
import { digest } from "./values.policy.ts";

const MIN_LEASE_TTL_MS = 1000;
const serviceGates = new Map<string, Promise<void>>();

/** Serializes open and retire operations per service ID so concurrent runs never race. */
async function withServiceGate<T>(serviceId: string, fn: () => Promise<T>): Promise<T> {
  const previous = serviceGates.get(serviceId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => gate);
  serviceGates.set(serviceId, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (serviceGates.get(serviceId) === chained) {
      serviceGates.delete(serviceId);
    }
  }
}

function serviceEndpointDigest(cap: ServiceCapability): string {
  return digest([
    cap.revision,
    JSON.stringify(cap.endpoint?.template ?? null),
    JSON.stringify(cap.endpoint?.catalog ?? null),
    JSON.stringify(cap.actions),
  ]);
}

interface ClusterRuntimeContext {
  readonly root: string;
  readonly rows: Endpoints;
  readonly broker: Broker;
  readonly servicePool: ServicePool;
  readonly signal: AbortSignal;
}

function serviceEndpointSpecFor(
  cap: ServiceCapability,
  options: { readonly run: string; readonly key: string; readonly deadline: number },
): Spec {
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} has no bound endpoint`);
  }
  return {
    run: options.run,
    sessionRun: `service:${cap.id}`,
    key: options.key,
    endpoint: cap.endpoint,
    deadline: options.deadline,
  };
}

/**
 * Computes the canonical workspace path and attempt-lease environment ID from the real filesystem path alone
 * (never including `cap.id`), so two programs naming the same workspace contend on the same lock/lease.
 */
function canonicalWorkspace(cwd: string): { readonly workspacePath: string; readonly environmentId: string } {
  const workspacePath = canonicalWorkspacePath(normalizeAbsolutePath(cwd));
  return { workspacePath, environmentId: deterministicUuidV4(["workspace", workspacePath]) };
}

function canonicalEnvironmentId(cwd: string): string {
  return canonicalWorkspace(cwd).environmentId;
}

async function openServiceCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: ServiceCapability,
  deadline: number,
): Promise<{ readonly live: CapabilityLive }> {
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} requires a bound endpoint`);
  }
  const ticketLive = await ctx.servicePool.acquire(row.run, cap, { signal: ctx.signal, deadline });
  const expectedDigest = serviceEndpointDigest(cap);
  try {
    const saved = await withServiceGate(cap.id, async () => {
      const existing = ctx.rows.readServiceEndpoint(cap.id);
      if (existing !== undefined) {
        if (existing.endpointDigest !== undefined && existing.endpointDigest !== expectedDigest) {
          throw new Error(
            `Shared service ${cap.id} is already bound to a different endpoint revision or argv`,
          );
        }
        return existing;
      }
      const key = crypto.randomUUID();
      const endpointLive = await openEndpoint(
        ctx.root,
        serviceEndpointSpecFor(cap, { run: `service:${cap.id}`, key, deadline }),
        ctx.signal,
      );
      ctx.rows.saveServiceEndpoint(cap.id, key, endpointLive, expectedDigest);
      return { key, live: endpointLive, endpointDigest: expectedDigest };
    });
    return {
      live: {
        ...ticketLive,
        binding: saved.live.binding,
        endpointLive: saved.live,
      },
    };
  } catch (error) {
    ctx.servicePool.release(cap.id, row.run, cap.capacity);
    throw error;
  }
}

async function retireServiceCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: ServiceCapability,
): Promise<void> {
  await withServiceGate(cap.id, async () => {
    ctx.servicePool.release(cap.id, row.run, cap.capacity);
    const saved = ctx.rows.readServiceEndpoint(cap.id);
    if (
      ctx.servicePool.activeRuns(cap.id).length === 0 &&
      cap.endpoint !== undefined &&
      saved !== undefined
    ) {
      const cleanupDeadline = Date.now() + cap.endpoint.cleanupMs;
      await retireEndpoint(
        ctx.root,
        serviceEndpointSpecFor(cap, { run: `service:${cap.id}`, key: saved.key, deadline: cleanupDeadline }),
        ctx.signal,
      );
      ctx.rows.deleteServiceEndpoint(cap.id);
    }
  });
}

async function serviceCheckerFor(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: ServiceCapability,
  options: {
    readonly capLive: Extract<CapabilityLive, { kind: "service" }>;
    readonly deadline: number;
  },
): Promise<Checker> {
  const { capLive, deadline } = options;
  const saved = ctx.rows.readServiceEndpoint(cap.id);
  const endpointLive = capLive.endpointLive ?? saved?.live;
  if (endpointLive === undefined || saved === undefined || cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} has no live bound endpoint`);
  }
  const inner = await endpointChecker(
    ctx.root,
    serviceEndpointSpecFor(cap, { run: row.run, key: saved.key, deadline }),
    endpointLive,
    ctx.signal,
  );
  const verifyTicket = (): void => {
    if (ctx.signal.aborted || !ctx.servicePool.isTicketActive(cap.id, row.run, capLive.ticketId)) {
      throw new Error(`Shared service ticket ${capLive.ticketId} is no longer active`);
    }
  };
  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted || !ctx.servicePool.isTicketActive(cap.id, row.run, capLive.ticketId)) {
        return undefined;
      }
      return endpointLive.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      verifyTicket();
      return await inner.send({ ...request, binding: endpointLive.binding });
    },
    async lookup(request: Request): Promise<Receipt | undefined> {
      verifyTicket();
      return await inner.lookup({ ...request, binding: endpointLive.binding });
    },
  };
}

async function acquireLeaseIfExclusive(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly cap: EndpointCapability; readonly seat: string; readonly deadline: number },
): Promise<LeaseFenceRecord | undefined> {
  if (options.cap.mode !== "exclusive") {
    return undefined;
  }
  const existing = row.leaseBindings?.[options.cap.id];
  if (existing !== undefined) {
    await verifyAndRenewLease(ctx.root, existing, {
      ttlMs: Math.max(MIN_LEASE_TTL_MS, options.deadline - Date.now()),
      limit: { deadline: options.deadline, signal: ctx.signal },
    });
    return existing;
  }
  const environmentId = canonicalEnvironmentId(options.cap.endpoint.template.cwd);
  return await acquireExclusiveLease(ctx.root, {
    seat: options.seat,
    runId: deterministicUuidV4(["run", row.run]),
    episodeId: deterministicUuidV4(["episode", row.run, options.cap.id]),
    environmentId,
    ttlMs: Math.max(MIN_LEASE_TTL_MS, options.deadline - Date.now()),
    limit: { deadline: options.deadline, signal: ctx.signal },
  });
}

async function openTerminalWithLease(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  cap: EndpointCapability,
  deadline: number,
): Promise<{ readonly live: CapabilityLive; readonly lease?: LeaseFenceRecord }> {
  const existing = row.capLives?.[cap.id];
  let existingTerm: Extract<CapabilityLive, { kind: "terminal" }> | undefined;
  if (existing?.kind === "terminal") {
    existingTerm = existing;
  }
  const live = await openTerminalEndpoint(
    ctx.root,
    { run: row.run, capId: cap.id, key: row.key, endpoint: cap.endpoint, deadline },
    { signal: ctx.signal, ...(existingTerm !== undefined && { existing: existingTerm }) },
  );
  try {
    const lease = await acquireLeaseIfExclusive(ctx, row, { cap, seat: live.seat, deadline });
    return { live, ...(lease !== undefined && { lease }) };
  } catch (error) {
    await retireTerminalEndpoint(ctx.root, live, {
      cleanupMs: cap.endpoint.cleanupMs,
      signal: ctx.signal,
    }).catch((retireError: unknown) => {
      throw new AggregateError([error, retireError], "Failed to acquire lease and roll back terminal");
    });
    throw error;
  }
}

function isolateLiveOf(row: Lifetime, cap: EndpointCapability, profile: string): IsolateLive {
  const launchKey = capLaunchKey(row.key, cap.id);
  return {
    kind: "isolate",
    launchKey,
    profile,
    epoch: row.activeEpoch ?? 1,
    binding: {
      launch: launchKey,
      realm: { run: row.run, id: cap.id, revision: 1 },
      child: cap.id,
      generation: 1,
    },
  };
}

export type { ClusterRuntimeContext };
export {
  acquireLeaseIfExclusive,
  canonicalEnvironmentId,
  canonicalWorkspace,
  isolateLiveOf,
  openServiceCap,
  openTerminalWithLease,
  retireServiceCap,
  serviceCheckerFor,
  serviceEndpointSpecFor,
};
