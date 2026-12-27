import { assemble, type Definition, type Unit } from "./authoring.ts";
import type { Binding, Port } from "./bindings.ts";
import { union } from "./declarations.policy.ts";
import { compose, type Fragment } from "./fragments.ts";
import type { Capability, ClusterBudget, ClusterSpec, ClusterWire, Source } from "./program-data.types.ts";

const token = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;
type Order = -1 | 0 | 1;

function compare(left: string, right: string): Order {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function identity(key: unknown): string {
  if (typeof key !== "string" || !token.test(key) || Object.hasOwn(Object.prototype, key)) {
    throw new Error(`Invalid cluster identity: ${String(key)}`);
  }
  return key;
}

/** Compute reverse-dependency drain order (dependents drain before their dependencies). */
function computeDrainOrder(caps: readonly Capability[]): string[] {
  const byId = new Map<string, Capability>(caps.map((entry) => [entry.id, entry]));
  const color = new Map<string, 1 | 2>();
  const topo: string[] = [];

  function visit(id: string): void {
    color.set(id, 1);
    const entry = byId.get(id);
    for (const dep of [...(entry?.dependsOn ?? [])].toSorted(compare)) {
      if (!byId.has(dep)) {
        throw new Error(`Unknown capability dependency: ${id} → ${dep}`);
      }
      const state = color.get(dep);
      if (state === 1) {
        throw new Error(`Cyclic capability dependency: ${id} → ${dep}`);
      }
      if (state === undefined) {
        visit(dep);
      }
    }
    color.set(id, 2);
    topo.push(id);
  }

  for (const id of [...byId.keys()].toSorted(compare)) {
    if (color.get(id) === undefined) {
      visit(id);
    }
  }
  return topo.toReversed();
}

interface ClusterOptions {
  readonly caps: readonly Capability[];
  readonly wires?: readonly ClusterWire[];
  readonly budget: ClusterBudget;
  readonly drainOrder?: readonly string[];
  readonly fragments?: readonly Fragment[];
  readonly terminals?: readonly string[];
}

function ownedSpec(spec: ClusterSpec, source: Source): ClusterSpec {
  const nested = source.clusters ?? [];
  const contained = new Set(nested.flatMap((cluster) => cluster.children ?? []));
  const children = nested
    .map((cluster) => cluster.name)
    .filter((name) => !contained.has(name))
    .toSorted(compare);
  const ruleIds = source.rules.map((rule) => rule.id).toSorted(compare);
  return { ...spec, ...(children.length > 0 && { children }), ...(ruleIds.length > 0 && { ruleIds }) };
}

/** Compose multiple capabilities and fragments into one cluster with reverse-dependency drain order. */
function group(
  name: string,
  options: ClusterOptions,
): {
  readonly spec: ClusterSpec;
  readonly caps: readonly Capability[];
  readonly source?: Source;
} {
  const clusterName = identity(name);
  const capsById = new Map<string, Capability>();
  for (const entry of options.caps) {
    const id = identity(entry.id);
    if (capsById.has(id)) {
      throw new Error(`Duplicate cluster capability: ${id}`);
    }
    capsById.set(id, entry);
  }
  const composed =
    options.fragments && compose(clusterName, options.fragments, { terminals: options.terminals ?? [] });
  const sortedCaps = union(
    "cluster capability",
    [...capsById.values(), ...(composed?.caps ?? [])],
    (entry) => entry.id,
  ).toSorted((a, b) => compare(a.id, b.id));
  let drainOrder: string[];
  if (options.drainOrder === undefined) {
    drainOrder = computeDrainOrder(sortedCaps);
  } else {
    drainOrder = [...options.drainOrder];
  }
  const wires = (options.wires ?? []).toSorted((a, b) =>
    compare(`${a.from}:${a.to}:${a.port}`, `${b.from}:${b.to}:${b.port}`),
  );
  const clusterSpec: ClusterSpec = {
    name: clusterName,
    caps: sortedCaps.map((entry) => entry.id),
    wires,
    budget: options.budget,
    drainOrder,
  };
  if (composed === undefined) {
    return { spec: clusterSpec, caps: sortedCaps };
  }
  return {
    spec: ownedSpec(clusterSpec, composed),
    caps: sortedCaps,
    source: {
      ...composed,
      caps: sortedCaps,
      clusters: [...(composed.clusters ?? []), ownedSpec(clusterSpec, composed)],
    },
  };
}

interface ProgramCluster extends Omit<Definition, "name" | "caps" | "limit" | "timeoutMs"> {
  readonly seats: Readonly<Record<string, Binding | Capability>>;
  readonly clients?: Readonly<Record<string, Binding | Capability>>;
  readonly streams?: Readonly<Record<string, Capability>>;
  readonly wires?: readonly (ClusterWire | readonly [Port, Port])[];
  readonly budget: { readonly maxActions: number; readonly maxWallMs: number };
}
function isService(member: Binding | Capability): boolean {
  if ("declaration" in member) {
    return member.declaration.kind === "service";
  }
  return member.kind === "service";
}
function cluster(name: string, options: ProgramCluster): Unit;
function cluster(name: string, options: ClusterOptions): ReturnType<typeof group>;
function cluster(name: string, options: ClusterOptions | ProgramCluster): Unit | ReturnType<typeof group> {
  if ("caps" in options) {
    return group(name, options);
  }
  const { seats, clients = {}, streams = {}, budget, wires = [], ...rest } = options;
  const owned = Object.values(seats);
  const borrowed = Object.values(clients);
  if (owned.some(isService) || !borrowed.every(isService)) {
    throw new Error("Separate owned seats from shared clients");
  }
  const source = assemble({
    ...rest,
    name,
    caps: [...owned, ...borrowed, ...Object.values(streams)],
    limit: budget.maxActions,
    timeoutMs: budget.maxWallMs,
  });
  const connections = wires.map((wire) => {
    if ("from" in wire) {
      return wire;
    }
    const [output, input] = wire;
    if (!(output.owner && input.owner && JSON.stringify(output.schema) === JSON.stringify(input.schema))) {
      throw new Error(`${name}: incompatible wire`);
    }
    return { from: output.owner, to: input.owner, port: output.name };
  });
  const caps = (source.caps ?? []).map((member) => {
    const upstream = connections.filter((wire) => wire.to === member.id).map((wire) => wire.from);
    if (upstream.length === 0) {
      return member;
    }
    return { ...member, dependsOn: [...new Set([...(member.dependsOn ?? []), ...upstream])] };
  });
  const { spec: base } = group(name, {
    caps,
    wires: connections,
    budget: { maxActions: budget.maxActions, timeoutMs: budget.maxWallMs },
  });
  const spec = ownedSpec(base, source);
  return { ...source, caps, spec, clusters: [...(source.clusters ?? []), spec] };
}

export type { ClusterOptions };
export { cluster, computeDrainOrder };
