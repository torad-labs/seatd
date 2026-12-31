import { assemble, type Definition, type Unit } from "./authoring.ts";
import type { Binding, Port } from "./bindings.ts";
import { applyDefaultSandbox, identity } from "./declarations.policy.ts";
import { compareKey } from "./field-schema.policy.ts";
import type {
  Capability,
  ClusterBudget,
  ClusterSpec,
  ClusterWire,
  SandboxConfig,
  Source,
} from "./program-data.types.ts";

/** Compute reverse-dependency drain order (dependents drain before their dependencies). */
function computeDrainOrder(caps: readonly Capability[]): string[] {
  const byId = new Map<string, Capability>(caps.map((entry) => [entry.id, entry]));
  const color = new Map<string, 1 | 2>();
  const topo: string[] = [];

  function visit(id: string): void {
    color.set(id, 1);
    const entry = byId.get(id);
    for (const dep of [...(entry?.dependsOn ?? [])].toSorted(compareKey)) {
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

  for (const id of [...byId.keys()].toSorted(compareKey)) {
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
  readonly sandbox?: SandboxConfig;
}

function ownedSpec(spec: ClusterSpec, source: Source): ClusterSpec {
  const nested = source.clusters ?? [];
  const contained = new Set(nested.flatMap((unit) => unit.children ?? []));
  const children = nested
    .map((unit) => unit.name)
    .filter((name) => !contained.has(name))
    .toSorted(compareKey);
  const ruleIds = source.rules.map((rule) => rule.id).toSorted(compareKey);
  return { ...spec, ...(children.length > 0 && { children }), ...(ruleIds.length > 0 && { ruleIds }) };
}

/** Compose multiple capabilities into one cluster with reverse-dependency drain order. */
function group(
  name: string,
  options: ClusterOptions,
): {
  readonly spec: ClusterSpec;
  readonly caps: readonly Capability[];
} {
  const clusterName = identity("cluster", name);
  const resolvedCaps = applyDefaultSandbox(options.caps, options.sandbox);
  const capsById = new Map<string, Capability>();
  for (const entry of resolvedCaps) {
    const id = identity("cluster", entry.id);
    if (capsById.has(id)) {
      throw new Error(`Duplicate cluster capability: ${id}`);
    }
    capsById.set(id, entry);
  }
  const sortedCaps = [...capsById.values()].toSorted((a, b) => compareKey(a.id, b.id));
  const wires = (options.wires ?? []).toSorted((a, b) =>
    compareKey(`${a.from}:${a.to}:${a.port}`, `${b.from}:${b.to}:${b.port}`),
  );
  const clusterSpec: ClusterSpec = {
    name: clusterName,
    caps: sortedCaps.map((entry) => entry.id),
    wires,
    budget: options.budget,
    drainOrder: computeDrainOrder(sortedCaps),
  };
  return { spec: clusterSpec, caps: sortedCaps };
}

interface ProgramCluster extends Omit<Definition, "name" | "caps" | "limit" | "timeoutMs"> {
  readonly sandbox?: SandboxConfig;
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
  const { seats, clients = {}, streams = {}, budget, wires = [], sandbox, ...rest } = options;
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
  const wiredCaps = (source.caps ?? []).map((member) => {
    const upstream = connections.filter((wire) => wire.to === member.id).map((wire) => wire.from);
    if (upstream.length === 0) {
      return member;
    }
    return { ...member, dependsOn: [...new Set([...(member.dependsOn ?? []), ...upstream])] };
  });
  const caps = applyDefaultSandbox(wiredCaps, sandbox);
  const { spec: base } = group(name, {
    caps,
    wires: connections,
    budget: { maxActions: budget.maxActions, timeoutMs: budget.maxWallMs },
  });
  const spec = ownedSpec(base, source);
  return { ...source, caps, spec, clusters: [...(source.clusters ?? []), spec] };
}

export type { SandboxConfig } from "./program-data.types.ts";
export type { ClusterOptions };
export { cluster, computeDrainOrder };
