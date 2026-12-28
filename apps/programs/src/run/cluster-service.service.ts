import type { EndpointCapability, ServiceCapability } from "@seatd/program/capabilities";
import type { Broker } from "../adapters/sqlite/broker.sqlite.ts";
import type { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { deterministicUuidV4 } from "./cluster-order.policy.ts";
import { endpointChecker, openEndpoint, type Spec } from "./endpoint.adapter.ts";
import {
  acquireExclusiveLease,
  LEASE_RENEW_INTERVAL_MS,
  verifyAndRenewLease,
} from "./lease-fence.adapter.ts";
import type { CapabilityLive, LeaseFenceRecord, Lifetime } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import { clientKey, provider, serviceEndpointDigest } from "./service-client-key.policy.ts";
import type { ServicePool } from "./service-pool.service.ts";
import { availableProvider } from "./service-pool-provider.adapter.ts";
import type { SubprogramRuntime } from "./subprogram.types.ts";
import { openTerminalEndpoint, retireTerminalEndpoint } from "./terminal-endpoint.adapter.ts";
import { digest } from "./values.policy.ts";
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
  options: { readonly run: string; readonly key: string; readonly deadline: number },
): Spec {
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} has no bound endpoint`);
  }
  return { ...options, sessionRun: `service:${cap.id}`, endpoint: cap.endpoint };
}

async function openServiceCap(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  client: ServiceCapability,
  { deadline, resume }: { deadline: number; resume?: string },
): Promise<{ readonly live: Extract<CapabilityLive, { kind: "service" }> }> {
  const cap = provider(client);
  if (cap.endpoint === undefined) {
    throw new Error(`Shared service ${cap.id} requires a bound endpoint`);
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
        throw new Error("Provider generation changed during admission");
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
  if (saved.live.binding.launch !== capLive.binding.launch) {
    throw new Error("Shared service ticket belongs to a retired provider");
  }
  const inner = await endpointChecker(
    ctx.root,
    serviceEndpointSpecFor(cap, { run: row.run, key: saved.key, deadline }),
    endpointLive,
    ctx.signal,
  );
  const current = (): Binding | undefined => {
    if (
      !ctx.signal.aborted &&
      ctx.rows.readServiceEndpoint(cap.id)?.key === saved.key &&
      ctx.servicePool.isTicketActive(cap.id, clientKey(row, client), capLive.ticketId)
    ) {
      return endpointLive.binding;
    }
    return undefined;
  };
  return ticketChecker(inner, current, client, capLive.ticketId);
}

function ticketChecker(
  inner: Checker,
  current: () => Binding | undefined,
  client: ServiceCapability,
  ticketId: string,
): Checker {
  const verifyTicket = (): Binding => {
    const binding = current();
    if (binding === undefined) {
      throw new Error(`Shared service ticket ${ticketId} is no longer active`);
    }
    return binding;
  };
  const deliver = async (
    request: Request,
    dispatch: (routed: Request) => Promise<Receipt | undefined>,
  ): Promise<Receipt | undefined> => {
    const binding = verifyTicket();
    const ticket = {
      id: ticketId,
      provider: client.serviceId ?? client.id,
      revision: client.snapshot ?? client.revision,
      client: client.namespace ?? client.id,
    };
    let routed: Request = { ...request, binding };
    if (client.serviceId !== undefined) {
      if (request.ticket && JSON.stringify(request.ticket) !== JSON.stringify(ticket)) {
        throw new Error("Service ticket changed since admission");
      }
      routed = { ...routed, ticket, fingerprint: digest([request.fingerprint, JSON.stringify(ticket)]) };
    }
    const receipt = await dispatch(routed);
    verifyTicket();
    if (client.serviceId === undefined || !receipt) {
      return receipt;
    }
    if (receipt.served !== ticket.revision) {
      throw new Error("Service receipt does not prove the requested revision");
    }
    return { ...receipt, request };
  };
  return {
    current,
    send: (request: Request): Promise<Receipt | undefined> =>
      deliver(request, (routed) => inner.send(routed)),
    lookup: (request: Request, mode?: "recorded"): Promise<Receipt | undefined> =>
      deliver(request, (routed) => inner.lookup(routed, mode)),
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
  openServiceCap,
  openTerminalWithLease,
  retireServiceCap,
  serviceCheckerFor,
  serviceEndpointSpecFor,
  withServiceGate,
};
