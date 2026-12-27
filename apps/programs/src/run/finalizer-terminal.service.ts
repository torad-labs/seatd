import { resolveCapabilityAction } from "./cluster-order.policy.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { finalizerAction } from "./finalizer-claim.policy.ts";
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

// An exited member does not need to own a live lease merely because another
// member still has work. Only a read of the original episode can precede proof.
function isTerminated(status: string, verb: string): boolean {
  return status === "drained" && ["kill", "close", "stop"].includes(verb);
}
function terminalRecovery(row: Lifetime, cut: Cut): ReadonlySet<string> {
  const candidates = new Set<string>();
  const mutation = new Set<string>();
  for (const entry of cut.finalizers ?? []) {
    const cap = resolveCapabilityAction(row.plan.caps ?? [], finalizerAction(entry))?.capability;
    if (cap?.kind === "terminal") {
      const verb = bareActionName(entry.action);
      if (verb === "waitExit") {
        candidates.add(cap.id);
      } else if (entry.status === "draining") {
        mutation.add(cap.id);
      } else if (isTerminated(entry.status, verb)) {
        candidates.add(cap.id);
      }
    }
  }
  for (const id of mutation) {
    candidates.delete(id);
  }
  return candidates;
}

function exitedTerminals(row: Lifetime, cut: Cut): ReadonlySet<string> {
  const exited = new Set<string>();
  for (const entry of cut.finalizers ?? []) {
    if (
      entry.status === "drained" &&
      entry.request !== undefined &&
      bareActionName(entry.action) === "waitExit" &&
      entry.receipt?.fields?.exitCode === 0
    ) {
      const cap = resolveCapabilityAction(row.plan.caps ?? [], entry.request.action)?.capability;
      if (cap?.kind === "terminal") {
        exited.add(cap.id);
      }
    }
  }
  return exited;
}

export { exitedTerminals, terminalRecovery, terminatingChecker };
