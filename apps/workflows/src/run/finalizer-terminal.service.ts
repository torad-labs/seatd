import { resolveCapabilityAction } from "./cluster-order.policy.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { releaseExclusiveLease } from "./lease-fence.adapter.ts";
import type { Lifetime } from "./lifetime.types.ts";
import type { Cut, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";

function terminatingChecker(
  checker: Checker,
  row: Lifetime,
  ctx: { root: string; signal: AbortSignal; deadline: number },
): Checker {
  return {
    ...checker,
    async send(request: Request): Promise<Receipt | undefined> {
      const capability = resolveCapabilityAction(row.plan.caps ?? [], request.action)?.capability;
      // A terminating finalizer ends the live generation. Release its exact fence
      // after claim but before exit; retirement still owns the reset after proof.
      if (
        capability?.kind === "terminal" &&
        ["kill", "stop", "close"].includes(bareActionName(request.action))
      ) {
        const lease = row.leaseBindings?.[capability.id];
        if (lease !== undefined) {
          const status = await releaseExclusiveLease(ctx.root, lease, {
            isClean: true,
            shouldReset: false,
            limit: { deadline: ctx.deadline, signal: ctx.signal },
          });
          if (status !== "released") {
            throw new Error(`Cannot release terminal lease for ${capability.id}`);
          }
        }
      }

      return await checker.send(request);
    },
  };
}

function exitedTerminals(cut: Cut): ReadonlySet<string> {
  const exited = new Set<string>();
  for (const entry of cut.finalizers ?? []) {
    if (
      entry.status === "drained" &&
      entry.cap !== undefined &&
      bareActionName(entry.action) === "waitExit" &&
      entry.receipt?.fields?.exitCode === 0
    ) {
      exited.add(entry.cap);
    }
  }
  return exited;
}

export { exitedTerminals, terminatingChecker };
