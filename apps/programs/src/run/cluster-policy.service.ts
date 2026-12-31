import { driverFor, MIN_LEASE_TTL_MS } from "./cluster-runtime.service.ts";
import type { ClusterRuntimeContext } from "./cluster-service.service.ts";
import { verifyAndRenewLease } from "./lease-fence.adapter.ts";
import type { Lifetime } from "./lifetime.types.ts";
import type { Receipt, Request } from "./reactions.policy.ts";

async function invokePolicyCapability(
  ctx: ClusterRuntimeContext,
  row: Lifetime,
  options: { readonly request: Request; readonly deadlineOverride?: number },
): Promise<Receipt | undefined> {
  const effectiveDeadline = options.deadlineOverride ?? row.started + row.plan.objective.timeoutMs;
  const resolveDriver = driverFor(ctx, row, effectiveDeadline);
  const { capability, binding, checker } = await resolveDriver(options.request, true);
  const lease = row.leaseBindings?.[capability.id];
  if (lease !== undefined) {
    await verifyAndRenewLease(ctx.root, lease, {
      ttlMs: Math.max(MIN_LEASE_TTL_MS, effectiveDeadline - Date.now()),
      limit: { deadline: effectiveDeadline, signal: ctx.signal },
    });
  }
  const routed = { ...options.request, binding };
  await checker.beforeClaim?.(routed);
  return await checker.send(routed);
}

export { invokePolicyCapability };
