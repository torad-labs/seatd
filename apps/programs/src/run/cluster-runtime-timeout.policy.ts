import type { Capability } from "@seatd/program/capabilities";
import { matchesShape } from "@seatd/program/schema-match";
import { type ResolvedCapabilityAction, resolveCapabilityAction } from "./cluster-order.policy.ts";
import type { Lifetime } from "./lifetime.types.ts";
import type { Receipt, Request } from "./reactions.policy.ts";

function nonStdioActionTimeoutOf(routed: ResolvedCapabilityAction): number | undefined {
  if (routed.capability.kind === "daemon-stream") {
    return undefined;
  }
  const { endpoint } = routed.capability;
  if (endpoint === undefined) {
    return undefined;
  }
  if (endpoint.template.io === "stdio" && endpoint.template.adapter === "stdio") {
    return undefined;
  }
  return endpoint.timeouts?.[routed.action];
}

function resolveFailureOutcomeName(
  row: Lifetime,
  capability: Capability,
  options: { readonly action: string; readonly outcomes: Readonly<Record<string, unknown>> },
): string | undefined {
  const routed = resolveCapabilityAction(row.plan.caps ?? [], options.action);
  let configuredFailure: string | undefined;
  if (capability.kind !== "daemon-stream" && routed !== undefined) {
    configuredFailure = capability.endpoint?.outcomes?.[routed.action]?.failure;
  }
  return configuredFailure ?? Object.keys(options.outcomes)[1];
}

function catchableTimeoutReceipt(
  row: Lifetime,
  capability: Capability,
  options: { readonly request: Request },
): Receipt | undefined {
  const { request } = options;
  const { contract } = row.plan.objective;
  const effect = contract?.effects[request.action];
  if (!(contract && effect)) {
    return undefined;
  }
  const failureOutcome = resolveFailureOutcomeName(row, capability, {
    action: request.action,
    outcomes: effect.outcomes,
  });
  if (failureOutcome === undefined || !Object.hasOwn(effect.outcomes, failureOutcome)) {
    return undefined;
  }
  const shape = effect.outcomes[failureOutcome];
  if (shape === undefined) {
    return undefined;
  }
  const rawFields = { timedOut: true, reason: "timeout" } as const;
  const projected = Object.fromEntries(
    Object.entries(rawFields).filter(([key]) => Object.hasOwn(shape, key)),
  );
  const registry = { ...contract.schemas, ...row.plan.schemas };
  if (!matchesShape(shape, projected, registry)) {
    return undefined;
  }
  return {
    request,
    application: `timeout:${request.operation}`,
    outcome: failureOutcome,
    fields: projected,
    ...(request.ticket !== undefined && { served: request.ticket.revision }),
  };
}

class ServiceProviderLostError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ServiceProviderLostError";
  }
}

function catchableProviderLostReceipt(
  row: Lifetime,
  capability: Capability,
  options: { readonly request: Request },
): Receipt | undefined {
  if (capability.kind !== "service") {
    return undefined;
  }
  const { request } = options;
  const { contract } = row.plan.objective;
  const effect = contract?.effects[request.action];
  const targetOutcome = effect?.onProviderLost;
  if (
    !(contract && effect) ||
    targetOutcome === undefined ||
    !Object.hasOwn(effect.outcomes, targetOutcome)
  ) {
    return undefined;
  }
  const shape = effect.outcomes[targetOutcome];
  if (shape === undefined) {
    return undefined;
  }
  const rawFields = { providerLost: true, reason: "provider_lost" } as const;
  const projected = Object.fromEntries(
    Object.entries(rawFields).filter(([key]) => Object.hasOwn(shape, key)),
  );
  const registry = { ...contract.schemas, ...row.plan.schemas };
  if (!matchesShape(shape, projected, registry)) {
    return undefined;
  }
  return {
    request,
    application: `provider-lost:${request.operation}`,
    outcome: targetOutcome,
    fields: projected,
    ...(request.ticket !== undefined && { served: request.ticket.revision }),
  };
}

export {
  catchableProviderLostReceipt,
  catchableTimeoutReceipt,
  nonStdioActionTimeoutOf,
  ServiceProviderLostError,
};
