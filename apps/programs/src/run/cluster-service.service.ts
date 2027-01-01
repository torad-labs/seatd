import type { EndpointCapability, ServiceCapability } from "@seatd/program/capabilities";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { capBinding, deterministicUuidV4 } from "./cluster-order.policy.ts";
import { openEndpoint, type Spec } from "./endpoint.adapter.ts";
import {
  acquireExclusiveLease,
  LEASE_RENEW_INTERVAL_MS,
  verifyAndRenewLease,
} from "./lease-fence.adapter.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import type { Binding } from "./reactions.policy.ts";
import { clientKey, provider, serviceEndpointDigest } from "./service-client-key.policy.ts";
import type { ServicePool } from "./service-pool.service.ts";
import { availableProvider } from "./service-pool-provider.adapter.ts";
import type { SubprogramRuntime } from "./subprogram.types.ts";
import { openTerminalEndpoint, retireTerminalEndpoint } from "./terminal-endpoint.adapter.ts";
import { endpointWithWorkspace, resolveCapWorkspace } from "./workspace-target.service.ts";

const MIN_LEASE_TTL_MS = 1000;
const IDLE_LEASE_INTERVALS = 3;
const serviceGates = new Map<string, Promise<void>>();

/** Serialize provider registration, not requests from independent clients. */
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

interface ClusterRuntimeContext {
  readonly root: string;
  readonly rows: Endpoints;
  readonly broker: Broker;
  readonly servicePool: ServicePool;
  readonly signal: AbortSignal;
  readonly subprograms?: SubprogramRuntime;
}

function serviceEndpointSpecFor(
  cap: ServiceCapability,
  options: Pick<Spec, "run" | "key" | "deadline" | "capId">,
): Spec {
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} has no bound endpoint`);
  }
  return { ...options, sessionRun: `service:${cap.id}`, endpoint: cap.endpoint };
}

function isPerRequestServiceLease(cap: ServiceCapability): boolean {
  return cap.lease === "request";
}

function unleasedServiceLive(
  row: Lifetime,
  client: ServiceCapability,
  options: { readonly cap: ServiceCapability; readonly resume?: string },
): { readonly live: Extract<CapabilityLive, { kind: "service" }> } {
  const { cap, resume } = options;
  const prior = row.capLives?.[client.id];
  let priorTicket: string | undefined;
  let priorBinding: Binding | undefined;
  if (prior?.kind === "service") {
    priorTicket = prior.ticketId;
    priorBinding = prior.binding;
  }
  const ticketId = priorTicket ?? resume ?? crypto.randomUUID();
  const binding = priorBinding ?? capBinding(row.run, cap.id, ticketId);
  return {
    live: {
      kind: "service",
      serviceId: cap.id,
      revision: cap.revision,
      ticketId,
      binding,
    },
  };
}

async function openServiceCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  client: ServiceCapability,
  { deadline, resume, isRequestAcquire }: { deadline: number; resume?: string; isRequestAcquire?: boolean },
): Promise<{ readonly live: Extract<CapabilityLive, { kind: "service" }> }> {
  const cap = provider(client);
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} requires a bound endpoint`);
  }
  if (isPerRequestServiceLease(client) && isRequestAcquire !== true) {
    return unleasedServiceLive(row, client, { cap, ...(resume !== undefined && { resume }) });
  }
  const expectedDigest = serviceEndpointDigest(cap);
  const gate = JSON.stringify([ctx.root, cap.id]);
  const keyForClient = clientKey(row, client);
  await withServiceGate(gate, () => availableProvider(ctx, cap, { deadline, digest: expectedDigest }));
  const ticketLive = await ctx.servicePool.acquire(keyForClient, cap, {
    signal: ctx.signal,
    ...(resume !== undefined && { resume }),
    deadline,
  });
  const saved = await withServiceGate(gate, async () => {
    try {
      ctx.signal.throwIfAborted();
      const existing = await availableProvider(ctx, cap, {
        deadline,
        digest: expectedDigest,
        acquiring: ticketLive.ticketId,
      });
      if (!ctx.servicePool.isTicketActive(cap.id, keyForClient, ticketLive.ticketId)) {
        return;
      }
      if (existing !== undefined) {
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
    } catch (error) {
      if (ctx.servicePool.isTicketActive(cap.id, keyForClient, ticketLive.ticketId)) {
        ctx.servicePool.release(cap.id, keyForClient, cap.capacity);
      }
      throw error;
    }
  });
  if (saved === undefined) {
    ctx.signal.throwIfAborted();
    return await openServiceCap(ctx, row, client, {
      deadline,
      ...(resume !== undefined && { resume }),
      ...(isRequestAcquire !== undefined && { isRequestAcquire }),
    });
  }
  return {
    live: {
      ...ticketLive,
      binding: saved.live.binding,
      endpointLive: saved.live,
    },
  };
}

function retireServiceCap(ctx: ClusterRuntimeContext, row: Lifetime, client: ServiceCapability): void {
  const cap = provider(client);
  // The provider outlives even its last client. Its owner controls shutdown.
  ctx.servicePool.release(cap.id, clientKey(row, client), cap.capacity);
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
  const idle = row.plan.objective.mode === "service" || row.plan.objective.mode === "attended";
  let ttlMs = LEASE_RENEW_INTERVAL_MS * IDLE_LEASE_INTERVALS;
  if (!idle) {
    // The business deadline stops new work, not the already-reserved cleanup.
    ttlMs = Math.max(MIN_LEASE_TTL_MS, options.deadline - Date.now() + options.cap.endpoint.cleanupMs);
  }
  if (existing !== undefined) {
    await verifyAndRenewLease(ctx.root, existing, {
      ttlMs,
      limit: { deadline: options.deadline, signal: ctx.signal },
    });
    return existing;
  }
  const { environmentId } = resolveCapWorkspace(options.cap, row.run);
  return await acquireExclusiveLease(ctx.root, {
    seat: options.seat,
    runId: deterministicUuidV4(["run", row.run]),
    episodeId: deterministicUuidV4(["episode", row.run, options.cap.id]),
    environmentId,
    ttlMs,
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
  const workspace = resolveCapWorkspace(cap, row.run);
  const live = await openTerminalEndpoint(
    ctx.root,
    {
      run: row.run,
      capId: cap.id,
      ...(row.terminalSeat !== undefined && row.terminalSeat !== "" && { seat: row.terminalSeat }),
      key: row.key,
      endpoint: endpointWithWorkspace(cap.endpoint, workspace.workspacePath),
      deadline,
    },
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

export type { ClusterRuntimeContext };
export {
  acquireLeaseIfExclusive,
  isPerRequestServiceLease,
  openServiceCap,
  openTerminalWithLease,
  retireServiceCap,
  serviceEndpointSpecFor,
  withServiceGate,
};
