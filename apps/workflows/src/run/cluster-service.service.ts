import type { EndpointCapability, ServiceCapability } from "@seatd/program/capabilities";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { capLaunchKey, deterministicUuidV4 } from "./cluster-order.policy.ts";
import { endpointChecker, openEndpoint, type Spec } from "./endpoint.adapter.ts";
import { acquireExclusiveLease, LEASE_RENEW_INTERVAL_MS, verifyAndRenewLease } from "./lease-fence.adapter.ts";
import type { CapabilityLive, IsolateLive, LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import type { ServicePool } from "./service-pool.service.ts";
import { openTerminalEndpoint, retireTerminalEndpoint } from "./terminal-endpoint.adapter.ts";
import { digest } from "./values.policy.ts";
import { endpointWithWorkspace, resolveCapWorkspace } from "./workspace-target.service.ts";

const MIN_LEASE_TTL_MS = 1000;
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

function provider(client: ServiceCapability): ServiceCapability {
  return { ...client, id: client.serviceId ?? client.id };
}

function clientKey(row: Lifetime, client: ServiceCapability): string {
  return client.serviceId === undefined ? row.run : JSON.stringify([row.run, client.id]);
}

function serviceEndpointDigest(cap: ServiceCapability): string {
  return digest([
    cap.revision,
    JSON.stringify(cap.endpoint?.template ?? null),
    JSON.stringify(cap.endpoint?.catalog ?? null),
    JSON.stringify(cap.endpoint?.actions ?? cap.actions),
    String(cap.capacity),
    String(cap.queue),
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

async function openServiceCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  client: ServiceCapability,
  deadline: number,
): Promise<{ readonly live: CapabilityLive }> {
  const cap = provider(client);
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} requires a bound endpoint`);
  }
  const expectedDigest = serviceEndpointDigest(cap);
  const registered = ctx.rows.readServiceEndpoint(cap.id);
  if (registered?.endpointDigest !== undefined && registered.endpointDigest !== expectedDigest) {
    throw new Error(`Shared service ${cap.id} has a different admission policy`);
  }
  const ticketLive = await ctx.servicePool.acquire(clientKey(row, client), cap, { signal: ctx.signal, deadline });
  const saved = await withServiceGate(JSON.stringify([ctx.root, cap.id]), async () => {
    try {
      ctx.signal.throwIfAborted();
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
    } catch (error) {
      ctx.servicePool.release(cap.id, clientKey(row, client), cap.capacity);
      throw error;
    }
  });
  return {
    live: {
      ...ticketLive,
      binding: saved.live.binding,
      endpointLive: saved.live,
    },
  };
}

function retireServiceCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  client: ServiceCapability,
): void {
  const cap = provider(client);
  // The provider outlives even its last client. Its owner controls shutdown.
  ctx.servicePool.release(cap.id, clientKey(row, client), cap.capacity);
}

async function serviceCheckerFor(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  client: ServiceCapability,
  options: {
    readonly capLive: Extract<CapabilityLive, { kind: "service" }>;
    readonly deadline: number;
  },
): Promise<Checker> {
  const cap = provider(client);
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
    if (ctx.signal.aborted || !ctx.servicePool.isTicketActive(cap.id, clientKey(row, client), capLive.ticketId)) {
      throw new Error(`Shared service ticket ${capLive.ticketId} is no longer active`);
    }
  };
  const deliver = async (method: "send" | "lookup", request: Request): Promise<Receipt | undefined> => {
    verifyTicket();
    const ticket = {
      id: capLive.ticketId,
      provider: cap.id,
      revision: client.snapshot ?? client.revision,
      client: client.namespace ?? client.id,
    };
    const routed = { ...request, binding: endpointLive.binding };
    const receipt = await inner[method](client.serviceId === undefined ? routed : {
      ...routed,
      ticket,
      fingerprint: digest([request.fingerprint, JSON.stringify(ticket)]),
    });
    verifyTicket();
    if (client.serviceId === undefined || !receipt) {
      return receipt;
    }
    const { served, ...result } = receipt;
    if (served !== ticket.revision) {
      throw new Error("Service receipt does not prove the requested revision");
    }
    return { ...result, request };
  };
  return {
    current(): Binding | undefined {
      if (ctx.signal.aborted || !ctx.servicePool.isTicketActive(cap.id, clientKey(row, client), capLive.ticketId)) {
        return undefined;
      }
      return endpointLive.binding;
    },
    async send(request: Request): Promise<Receipt | undefined> {
      return await deliver("send", request);
    },
    async lookup(request: Request): Promise<Receipt | undefined> {
      return await deliver("lookup", request);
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
  const idle = row.plan.objective.mode === "service" || row.plan.objective.mode === "attended";
  const ttlMs = idle ? LEASE_RENEW_INTERVAL_MS * 3 : Math.max(MIN_LEASE_TTL_MS, options.deadline - Date.now());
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
  isolateLiveOf,
  openServiceCap,
  openTerminalWithLease,
  retireServiceCap,
  serviceCheckerFor,
};
