import type { Capability, ClusterSpec, EndpointCapability } from "@seatd/program/capabilities";
import type { CapabilityLive, IsolateLive, Lifetime, Live, SubprogramLive } from "./lifetime.types.ts";
import type { Binding, Receipt, Request } from "./reactions.types.ts";
import { digest } from "./values.policy.ts";

const CAP_KEY_LENGTH = 32;
const UUID_P1_END = 8;
const UUID_P2_END = 12;
const UUID_P3_END = 15;
const UUID_P4_END = 18;
const UUID_P5_END = 30;

function capLaunchKey(runKey: string, capId: string): string {
  return digest([runKey, capId]).slice(0, CAP_KEY_LENGTH);
}

/** Deterministic UUIDv4-formatted identifier for shared mutable attempt-lease environments. */
function deterministicUuidV4(parts: readonly string[]): string {
  const hex = digest(parts);
  const p1 = hex.slice(0, UUID_P1_END);
  const p2 = hex.slice(UUID_P1_END, UUID_P2_END);
  const p3 = `4${hex.slice(UUID_P2_END, UUID_P3_END)}`;
  const p4 = `8${hex.slice(UUID_P3_END, UUID_P4_END)}`;
  const p5 = hex.slice(UUID_P4_END, UUID_P5_END);
  return `${p1}-${p2}-${p3}-${p4}-${p5}`;
}

function isolateLiveOf(row: Lifetime, cap: EndpointCapability, profile: string): IsolateLive {
  const launchKey = capLaunchKey(row.key, cap.id);
  return {
    kind: "isolate",
    launchKey,
    profile,
    epoch: row.activeEpoch ?? 1,
    binding: {
      launch: launchKey,
      realm: { run: row.run, id: cap.id, revision: 1 },
      child: cap.id,
      generation: 1,
    },
  };
}

function subprogramLiveOf(row: Lifetime, cap: EndpointCapability): SubprogramLive {
  const launchKey = capLaunchKey(row.key, cap.id);
  return {
    kind: "subprogram",
    launchKey,
    binding: {
      launch: launchKey,
      realm: { run: row.run, id: cap.id, revision: 1 },
      child: cap.id,
      generation: 1,
    },
  };
}

interface ResolvedCapabilityAction {
  readonly capability: Capability;
  readonly action: string;
}

function capabilityActions(cap: Capability): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  if (cap.kind === "daemon-stream") {
    return [];
  }
  return cap.endpoint.actions;
}

function qualifiedAction(cap: Capability, actionName: string): ResolvedCapabilityAction | undefined {
  if (!actionName.startsWith(`${cap.id}.`)) {
    return undefined;
  }
  const action = actionName.slice(cap.id.length + 1);
  const actions = capabilityActions(cap);
  if (actions.includes(action) || actions.includes(actionName)) {
    return { capability: cap, action };
  }
  return undefined;
}

/**
 * Routes `capId.action` or a unique unqualified `action` name to its owning capability in `caps`. An ID and an action
 * may both contain dots; the shortest ID that owns the rest of the name wins.
 */
function resolveCapabilityAction(
  caps: readonly Capability[],
  actionName: string,
): ResolvedCapabilityAction | undefined {
  if (actionName.includes(".")) {
    return caps
      .map((cap) => qualifiedAction(cap, actionName))
      .filter((match) => match !== undefined)
      .toSorted((left, right) => left.capability.id.length - right.capability.id.length)[0];
  }
  const matches: ResolvedCapabilityAction[] = [];
  for (const cap of caps) {
    if (capabilityActions(cap).includes(actionName)) {
      matches.push({ capability: cap, action: actionName });
    }
  }
  if (matches.length === 1) {
    return matches[0];
  }
  return undefined;
}

/** Topological startup order: dependencies start before dependents. */
function startupOrder(caps: readonly Capability[]): Capability[] {
  const byId = new Map(caps.map((cap) => [cap.id, cap]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: Capability[] = [];

  function visit(id: string): void {
    if (visited.has(id)) {
      return;
    }
    if (visiting.has(id)) {
      throw new Error(`Cyclic capability dependency involving ${id}`);
    }
    visiting.add(id);
    const cap = byId.get(id);
    if (cap !== undefined) {
      for (const dep of [...(cap.dependsOn ?? [])].toSorted()) {
        visit(dep);
      }
      ordered.push(cap);
    }
    visiting.delete(id);
    visited.add(id);
  }

  for (const id of [...byId.keys()].toSorted()) {
    visit(id);
  }
  return ordered;
}

/** Explicit preference breaks ties only between independent members, even across nested clusters. */
function teardownOrder(caps: readonly Capability[], clusters?: readonly ClusterSpec[]): Capability[] {
  const byId = new Map(caps.map((cap) => [cap.id, cap]));
  const pending = new Set<Capability>();
  for (const cluster of clusters ?? []) {
    for (const id of cluster.drainOrder) {
      const member = byId.get(id);
      if (member !== undefined) {
        pending.add(member);
      }
    }
  }
  for (const member of startupOrder(caps).toReversed()) {
    pending.add(member);
  }
  const result: Capability[] = [];
  while (pending.size > 0) {
    const remaining = [...pending];
    const next = remaining.find(({ id }) => !remaining.some((member) => member.dependsOn?.includes(id)));
    if (next === undefined) {
      throw new Error("Cyclic capability drain order");
    }
    pending.delete(next);
    result.push(next);
  }
  return result;
}

const SEAT_LENGTH = 16;

function primaryBindingOf(row: Lifetime, capLives: Readonly<Record<string, CapabilityLive>>): Live {
  const firstPipe = Object.values(capLives).find(
    (entry): entry is Live & { readonly kind: "pipe-tool" | "pipe-agent" | "transform-wasm" } =>
      entry.kind === "pipe-tool" || entry.kind === "pipe-agent" || entry.kind === "transform-wasm",
  );
  if (firstPipe !== undefined) {
    const { binding, source, child, attempt, episode, seat } = firstPipe;
    return { binding, source, child, attempt, episode, seat };
  }
  const [first] = Object.values(capLives);
  const binding: Binding = first?.binding ?? {
    launch: row.key,
    realm: { run: row.run, id: "cluster", revision: 1 },
    child: "cluster",
    generation: 1,
  };
  return {
    binding,
    source: `cluster:${row.run}`,
    child: 1,
    attempt: 1,
    episode: "seat_1",
    seat: row.key.slice(0, SEAT_LENGTH),
  };
}

function projectContractReceipt(row: Lifetime, request: Request, original: Receipt): Receipt {
  let receipt = original;
  if (receipt.fields?.assisted === true) {
    receipt = { ...receipt, assisted: true };
  }
  const effect = row.plan.objective.contract?.effects[request.action];
  if (effect === undefined) {
    return { ...receipt, request };
  }
  const { outcome } = receipt;
  if (!Object.hasOwn(effect.outcomes, outcome)) {
    return { ...receipt, outcome, request };
  }
  const shape = effect.outcomes[outcome];
  if (shape === undefined) {
    return { ...receipt, outcome, request };
  }
  const requiredKeys = Object.keys(shape);
  if (requiredKeys.length === 0) {
    return { ...receipt, outcome, request, fields: {} };
  }
  const projected: Record<string, NonNullable<Receipt["fields"]>[string]> = {};
  for (const key of requiredKeys) {
    const value = receipt.fields?.[key];
    if (value !== undefined) {
      projected[key] = value;
    }
  }
  return { ...receipt, outcome, request, fields: projected };
}

export type { ResolvedCapabilityAction };
export {
  capLaunchKey,
  deterministicUuidV4,
  isolateLiveOf,
  primaryBindingOf,
  projectContractReceipt,
  resolveCapabilityAction,
  startupOrder,
  subprogramLiveOf,
  teardownOrder,
};
