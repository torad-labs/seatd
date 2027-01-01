import type { Capability } from "@seatd/program/capabilities";
import { MANAGED_UNKNOWN_LAUNCH } from "@seatd/protocol/managed-pipes";
import { projectContractReceipt, resolveCapabilityAction } from "./cluster-order.policy.ts";
import {
  catchableProviderLostReceipt,
  catchableTimeoutReceipt,
  ServiceProviderLostError,
} from "./cluster-runtime-timeout.policy.ts";
import { type ClusterRuntimeContext, retireServiceCap } from "./cluster-service.service.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";
import type { Lifetime } from "./lifetime.types.ts";
import { DaemonRefusal } from "./managed.adapter.ts";
import type { Binding, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";

interface ServiceDriver {
  readonly capability: Capability;
  readonly checker: Checker;
  readonly binding: Binding;
}

interface RecoveryPolicy {
  readonly canCatchTimeout: boolean;
  readonly canCatchProviderLost: boolean;
  readonly effectiveDeadline: number;
}

function isProviderLossFailure(error: unknown): boolean {
  return (
    error instanceof ServiceProviderLostError ||
    (error instanceof DaemonRefusal && error.message === MANAGED_UNKNOWN_LAUNCH)
  );
}

function recoverProviderLost(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly capability: Capability | undefined;
    readonly request: Request;
    readonly effectiveDeadline: number;
  },
): Receipt | undefined {
  const { capability, request, effectiveDeadline } = options;
  if (capability?.kind !== "service" || ctx.signal.aborted || Date.now() >= effectiveDeadline) {
    return undefined;
  }
  const fallback = catchableProviderLostReceipt(row, capability, { request });
  if (fallback === undefined) {
    return undefined;
  }
  retireServiceCap(ctx, row, capability);
  return projectContractReceipt(row, request, fallback);
}

function recoverActionError(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly capability: Capability;
    readonly request: Request;
    readonly error: unknown;
    readonly policy: RecoveryPolicy;
  },
): Receipt | undefined {
  const { capability, request, error, policy } = options;
  if (
    policy.canCatchTimeout &&
    error instanceof EndpointDeadlineError &&
    !ctx.signal.aborted &&
    Date.now() < policy.effectiveDeadline
  ) {
    const fallback = catchableTimeoutReceipt(row, capability, { request });
    if (fallback !== undefined) {
      return projectContractReceipt(row, request, fallback);
    }
  }
  if (policy.canCatchProviderLost && isProviderLossFailure(error)) {
    return recoverProviderLost(ctx, row, {
      capability,
      request,
      effectiveDeadline: policy.effectiveDeadline,
    });
  }
  return undefined;
}

async function resolveServiceAwareDriver(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly request: Request;
    resolveDriver(request: Request): Promise<ServiceDriver>;
    readonly policy: RecoveryPolicy;
  },
): Promise<{ readonly driver?: ServiceDriver; readonly fallback?: Receipt }> {
  const { request, resolveDriver, policy } = options;
  const routed = resolveCapabilityAction(row.plan.caps ?? [], request.action)?.capability;
  try {
    return { driver: await resolveDriver(request) };
  } catch (error) {
    if (policy.canCatchProviderLost && isProviderLossFailure(error)) {
      const fallback = recoverProviderLost(ctx, row, {
        capability: routed,
        request,
        effectiveDeadline: policy.effectiveDeadline,
      });
      if (fallback !== undefined) {
        return { fallback };
      }
    }
    throw error;
  }
}

async function runServiceAware(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: {
    readonly request: Request;
    resolveDriver(request: Request): Promise<ServiceDriver>;
    runWithDriver(driver: ServiceDriver): Promise<Receipt | undefined>;
    readonly policy: RecoveryPolicy;
  },
): Promise<Receipt | undefined> {
  const { request, policy } = options;
  const resolved = await resolveServiceAwareDriver(ctx, row, options);
  if (resolved.driver === undefined) {
    return resolved.fallback;
  }
  const { driver } = resolved;
  let reply: Receipt | undefined;
  try {
    reply = await options.runWithDriver(driver);
  } catch (error) {
    const recovered = recoverActionError(ctx, row, {
      capability: driver.capability,
      request,
      error,
      policy,
    });
    if (recovered !== undefined) {
      return recovered;
    }
    throw error;
  }
  if (reply !== undefined) {
    return projectContractReceipt(row, request, reply);
  }
  if (policy.canCatchProviderLost) {
    return recoverProviderLost(ctx, row, {
      capability: driver.capability,
      request,
      effectiveDeadline: policy.effectiveDeadline,
    });
  }
  return undefined;
}

export type { ServiceDriver };
export { runServiceAware };
