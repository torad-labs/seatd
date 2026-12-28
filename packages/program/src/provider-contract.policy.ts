import { compareKey } from "./field-schema.policy.ts";
import type { Capability, CheckObjective, ServiceCapability } from "./program-data.types.ts";
import { named } from "./requirements.policy.ts";
import { isRecord, text } from "./schema.policy.ts";
import { SUBPROGRAM_ADAPTER } from "./subprogram-binding.policy.ts";

interface Pool {
  readonly capacity: number;
  readonly clients: number;
}
type Pools = ReadonlyMap<string, Pool>;

function poolDemand(caps: readonly Capability[]): Pools {
  const pools = new Map<string, Pool>();
  for (const cap of caps.filter((candidate) => candidate.kind === "service")) {
    const provider = cap.serviceId ?? cap.id;
    const previous = pools.get(provider);
    const clients = (previous?.clients ?? 0) + 1;
    pools.set(provider, { clients, capacity: cap.capacity });
  }
  return pools;
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key: string, entry: unknown) => {
    if (!isRecord(entry)) {
      return entry;
    }
    return Object.fromEntries(
      Object.keys(entry)
        .toSorted(compareKey)
        .map((key) => [key, entry[key]]),
    );
  });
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
      cap.kind === "pipe-tool" &&
      cap.endpoint.catalog.adapter === SUBPROGRAM_ADAPTER &&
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
    for (const [id, pool] of poolDemand(caps)) {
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
