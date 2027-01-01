import type { ServiceCapability } from "@seatd/program/capabilities";
import { ServiceProviderLostError } from "./cluster-runtime-timeout.policy.ts";
import {
  type ClusterRuntimeContext,
  isPerRequestServiceLease,
  retireServiceCap,
  serviceEndpointSpecFor,
} from "./cluster-service.service.ts";
import { endpointChecker } from "./endpoint.adapter.ts";
import type { CapabilityLive, Lifetime } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";
import { clientKey, provider } from "./service-client-key.policy.ts";
import { digest } from "./values.policy.ts";

function ticketChecker(
  inner: Checker,
  current: () => Binding | undefined,
  options: { readonly client: ServiceCapability; readonly ticketId: string },
): Checker {
  const { client, ticketId } = options;
  const verifyTicket = (): Binding => {
    const binding = current();
    if (binding === undefined) {
      throw new ServiceProviderLostError(`Shared service ticket ${ticketId} is no longer active`);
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
    if (receipt === undefined) {
      verifyTicket();
      return undefined;
    }
    if (client.serviceId === undefined) {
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

async function serviceCheckerFor(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly client: ServiceCapability;
    readonly capLive: Extract<CapabilityLive, { kind: "service" }>;
    readonly deadline: number;
  },
): Promise<Checker> {
  const { client, capLive, deadline } = options;
  const cap = provider(client);
  const saved = ctx.rows.readServiceEndpoint(cap.id);
  const endpointLive = capLive.endpointLive ?? saved?.live;
  if (endpointLive === undefined || saved === undefined || cap.endpoint === undefined) {
    throw new ServiceProviderLostError(`Shared service ${cap.id} has no live bound endpoint`);
  }
  if (saved.live.binding.launch !== capLive.binding.launch) {
    throw new ServiceProviderLostError("Shared service ticket belongs to a retired provider");
  }
  let inner: Checker;
  try {
    inner = await endpointChecker(
      ctx.root,
      serviceEndpointSpecFor(cap, { run: row.run, key: saved.key, deadline, capId: client.id }),
      endpointLive,
      ctx.signal,
    );
  } catch (error) {
    if (ctx.rows.readServiceEndpoint(cap.id)?.key !== saved.key) {
      throw new ServiceProviderLostError("Shared service ticket belongs to a retired provider", {
        cause: error,
      });
    }
    throw error;
  }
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
  const activeChecker = ticketChecker(inner, current, { client, ticketId: capLive.ticketId });
  if (!isPerRequestServiceLease(client)) {
    return activeChecker;
  }
  const recordedCurrent = (): Binding | undefined => {
    if (!ctx.signal.aborted && ctx.rows.readServiceEndpoint(cap.id)?.key === saved.key) {
      return endpointLive.binding;
    }
    return undefined;
  };
  const recordedChecker = ticketChecker(inner, recordedCurrent, { client, ticketId: capLive.ticketId });
  const releaseOnSettle = (): void => {
    retireServiceCap(ctx, row, client);
  };
  return {
    current,
    async send(request: Request): Promise<Receipt | undefined> {
      try {
        return await activeChecker.send(request);
      } finally {
        releaseOnSettle();
      }
    },
    async lookup(request: Request, mode?: "recorded"): Promise<Receipt | undefined> {
      if (mode === "recorded") {
        return await recordedChecker.lookup(request, mode);
      }
      try {
        return await activeChecker.lookup(request, mode);
      } finally {
        releaseOnSettle();
      }
    },
  };
}

export { serviceCheckerFor };
