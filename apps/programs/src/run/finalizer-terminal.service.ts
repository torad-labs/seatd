import { resolveCapabilityAction } from "./cluster-order.policy.ts";
import { withDaemon } from "./daemon-connection.adapter.ts";
import { declaredReceipt } from "./endpoint-driver.policy.ts";
import { bareActionName } from "./endpoint-evidence.policy.ts";
import { finalizerAction } from "./finalizer-claim.policy.ts";
import { releaseExclusiveLease } from "./lease-fence.adapter.ts";
import type { Lifetime } from "./lifetime.types.ts";
import type { Cut, Receipt, Request } from "./reactions.policy.ts";
import type { Checker } from "./reactions.service.ts";

const ending = new Set(["kill", "stop", "close"]);

interface Context {
  readonly root: string;
  readonly signal: AbortSignal;
  readonly deadline: number;
}

// A release only proves that admission stopped. The durable result for the
// exact episode can prove termination; an absent seat or a different occupant cannot.
async function lookupExit(row: Lifetime, request: Request, ctx: Context): Promise<Receipt | undefined> {
  const cap = resolveCapabilityAction(row.plan.caps ?? [], request.action)?.capability;
  if (cap?.kind !== "terminal") {
    return;
  }
  const live = row.capLives?.[cap.id];
  if (
    live?.kind !== "terminal" ||
    row.run !== request.run ||
    !Bun.deepEquals(live.binding, request.binding)
  ) {
    throw new Error("Terminal finalizer binding changed");
  }
  const { seat, episode } = live;
  const result = await withDaemon(ctx.root, (client) => client.result({ seat, episode }), ctx);
  if (!result.ok) {
    throw new Error(`Terminal exit lookup failed for ${seat}: ${result.error.reason}`);
  }
  if (result.value.state !== "exited" || result.value.episode !== episode || result.value.seat !== seat) {
    return;
  }
  const { end } = result.value;
  if (end && ["spawnFailed", "faultTruncated", "daemonShutdown"].includes(end.reason)) {
    return;
  }
  const spec = { endpoint: cap.endpoint, capId: cap.id };
  return declaredReceipt(spec, {
    request,
    application: `terminal-exit:${seat}:${episode}`,
    outcome: "terminal.ok",
    fields: { seat, episode, state: "exited", ...(end && { reason: end.reason }) },
    ...(request.ticket && { served: request.ticket.revision }),
  });
}

function terminatingChecker(checker: Checker, row: Lifetime, ctx: Context): Checker {
  return {
    ...checker,
    async lookup(request: Request, mode?: "recorded"): Promise<Receipt | undefined> {
      if (
        ending.has(bareActionName(request.action)) &&
        resolveCapabilityAction(row.plan.caps ?? [], request.action)?.capability.kind === "terminal"
      ) {
        return await lookupExit(row, request, ctx);
      }
      return await checker.lookup(request, mode);
    },
    async send(request: Request): Promise<Receipt | undefined> {
      const capability = resolveCapabilityAction(row.plan.caps ?? [], request.action)?.capability;
      // A terminating finalizer ends the live generation. Release its exact fence
      // after claim but before exit; retirement still owns the reset after proof.
      if (capability?.kind === "terminal" && ending.has(bareActionName(request.action))) {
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
function terminalRecovery(row: Lifetime, cut: Cut): ReadonlySet<string> {
  const candidates = new Set<string>();
  const mutation = new Set<string>();
  for (const entry of cut.finalizers ?? []) {
    const cap = resolveCapabilityAction(row.plan.caps ?? [], finalizerAction(entry))?.capability;
    if (cap?.kind === "terminal") {
      const verb = bareActionName(entry.action);
      if (verb === "waitExit" || (entry.request && ending.has(verb))) {
        candidates.add(cap.id);
      } else if (entry.status === "draining") {
        mutation.add(cap.id);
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
      ((bareActionName(entry.action) === "waitExit" && entry.receipt?.fields?.exitCode === 0) ||
        (ending.has(bareActionName(entry.action)) && entry.receipt?.fields?.state === "exited"))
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
