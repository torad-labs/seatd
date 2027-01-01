import type { ServiceCapability } from "@seatd/program/capabilities";
import { ServiceProviderLostError } from "./cluster-runtime-timeout.policy.ts";
import { type ClusterRuntimeContext, openServiceCap } from "./cluster-service.service.ts";
import { serviceCheckerFor } from "./cluster-service-checker.service.ts";
import type { CapabilityLive, Lifetime } from "./lifetime.types.ts";
import type { Binding, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";

interface Route {
  capability: ServiceCapability;
  capLive: Extract<CapabilityLive, { kind: "service" }>;
  request: Request;
  isPreflight: boolean;
  effectiveDeadline: number;
}
async function resolveService(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  { capability, capLive, request, isPreflight, effectiveDeadline }: Route,
): Promise<{ capability: ServiceCapability; checker: Checker; binding: Binding }> {
  // Reconnect only before claiming new work. Neither delivery nor recovery
  // may rebind an unresolved operation, including pre-upgrade claims.
  let live = capLive;
  if (isPreflight) {
    ({ live } = await openServiceCap(ctx, row, capability, {
      deadline: effectiveDeadline,
      resume: capLive.ticketId,
      isRequestAcquire: capability.lease === "request",
    }));
  } else {
    const expected = ctx.rows.serviceLaunch(row.run, request.operation) ?? JSON.stringify(capLive.binding);
    const saved = ctx.rows.readServiceEndpoint(capLive.serviceId);
    if (!saved || JSON.stringify(saved.live.binding) !== expected) {
      throw new ServiceProviderLostError("Shared service operation belongs to a retired provider");
    }
    live = { ...capLive, endpointLive: saved.live, binding: saved.live.binding };
  }
  const checker = await serviceCheckerFor(ctx, row, {
    client: capability,
    capLive: live,
    deadline: effectiveDeadline,
  });
  return { capability, checker, binding: live.binding };
}

export { resolveService };
