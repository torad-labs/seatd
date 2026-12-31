import { canonical } from "./declarations.policy.ts";
import type { Capability, CheckObjective, ServiceCapability } from "./program-data.types.ts";
import { named } from "./requirements.policy.ts";
import { text } from "./schema.policy.ts";
import { isSubprogramCapability } from "./subprogram-binding.policy.ts";

interface Pool {
  readonly capacity: number;
  readonly clients: number;
}
type Pools = ReadonlyMap<string, Pool>;

interface PoolDemandOptions {
  readonly isHolding?: boolean;
}

interface PoolCount {
  readonly runClients: number;
  readonly hasRequestClient: boolean;
  readonly capacity: number;
}

function summarizePoolCounts(caps: readonly Capability[]): Map<string, PoolCount> {
  const counts = new Map<string, PoolCount>();
  for (const cap of caps) {
    if (cap.kind === "service") {
      const provider = cap.serviceId ?? cap.id;
      const current = counts.get(provider) ?? {
        runClients: 0,
        hasRequestClient: false,
        capacity: cap.capacity,
      };
      if (cap.lease === "request") {
        counts.set(provider, { ...current, hasRequestClient: true });
      } else {
        counts.set(provider, { ...current, runClients: current.runClients + 1 });
      }
    }
  }
  return counts;
}

function poolDemand(caps: readonly Capability[], options?: PoolDemandOptions): Pools {
  const isHolding = options?.isHolding ?? true;
  const pools = new Map<string, Pool>();
  for (const [provider, summary] of summarizePoolCounts(caps)) {
    let transient = 0;
    if (!isHolding && summary.hasRequestClient) {
      transient = 1;
    }
    const clients = summary.runClients + transient;
    if (clients > 0) {
      pools.set(provider, { clients, capacity: summary.capacity });
    }
  }
  return pools;
}

function pinProvider(cap: ServiceCapability, providers: Map<string, string>): void {
  const provider = cap.serviceId ?? cap.id;
  if (
    !named(provider) ||
    (cap.snapshot !== undefined && !text(cap.snapshot)) ||
    (cap.namespace !== undefined && !text(cap.namespace))
  ) {
    throw new Error(`${cap.id}: invalid provider identity, namespace or snapshot`);
  }
  // A namespace or a snapshot is per client. The launched provider and scheduling policy are shared.
  const pin = canonical([cap.revision, cap.capacity, cap.queue, cap.endpoint ?? null]);
  const previous = providers.get(provider);
  if (previous !== undefined && previous !== pin) {
    throw new Error(`${provider}: provider revision, adapter or capacity changed within the group`);
  }
  providers.set(provider, pin);
}

function assertSubprogramGrants(member: CheckObjective): void {
  for (const cap of member.caps ?? []) {
    const needsGrant =
      isSubprogramCapability(cap) &&
      cap.endpoint.actions.some((action) => action === "run" || action === "spawnLoop");
    if (needsGrant && !member.extension?.ports.some((port) => port.id === cap.id)) {
      throw new Error(`${cap.id}: subprogram capability requires a matching extension port grant`);
    }
  }
}

function checkProviders(goal: CheckObjective): void {
  const providers = new Map<string, string>();
  const queue = [goal];
  for (const member of queue) {
    assertSubprogramGrants(member);
    const caps = member.caps ?? [];
    for (const cap of caps) {
      if (cap.kind === "service") {
        pinProvider(cap, providers);
      }
    }
    for (const [id, pool] of poolDemand(caps, { isHolding: false })) {
      if (pool.clients > pool.capacity) {
        throw new Error(
          `WAIT_CYCLE: ${member.action} → service:${id} → ${member.action}; the client set cannot fit the provider`,
        );
      }
    }
    for (const port of member.extension?.ports ?? []) {
      queue.push(port.child);
    }
  }
}

export type { Pools };
export { checkProviders, poolDemand };
