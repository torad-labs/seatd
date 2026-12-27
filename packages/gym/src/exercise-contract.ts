import type {
  Binding,
  ClusterSpec,
  Effect,
  MonitorStateSpec,
  Shape,
  Source,
  SpecMonitor,
} from "@seatd/program/program";
import { compatible, type Handle, resolve, type Scope } from "./binding.ts";

type Inherited = Pick<
  Source,
  | "requiredReceipts"
  | "members"
  | "scopes"
  | "schemas"
  | "emits"
  | "awakeables"
  | "effects"
  | "clusters"
  | "mode"
  | "policy"
  | "limit"
  | "timeoutMs"
>;

interface Context {
  scope: Scope;
  caps: readonly Binding[];
  production: readonly Handle[];
  world: Handle;
}

function monitorFor(monitor: SpecMonitor, name: string, local: (port: string) => string): SpecMonitor {
  const states: Record<string, MonitorStateSpec> = {};
  for (const [key, state] of Object.entries(monitor.states)) {
    const on = Object.entries(state.on ?? {}).map(([event, value]) => [local(event), value]);
    states[key] = {
      ...state,
      ...(state.on && { on: Object.fromEntries(on) }),
      ...(state.escape !== undefined && { escape: local(state.escape) }),
    };
  }
  return { ...monitor, name: `${name}.${monitor.name}`, observes: monitor.observes.map(local), states };
}

function clusterFor(cluster: ClusterSpec, ctx: Context, local: (port: string) => string): ClusterSpec {
  const member = (id: string): string => {
    if (ctx.production.some((capability) => capability.id === id)) {
      return ctx.world.id;
    }
    if (!(ctx.caps.some((cap) => cap.id === id) && [...ctx.scope.allowed.values()].includes(id))) {
      throw new Error(`Unknown participant member: ${id}`);
    }
    return id;
  };
  const caps = cluster.caps.map(member);
  if (new Set(caps).size !== caps.length) {
    throw new Error("Cannot merge distinct lifecycle members into one replacement");
  }
  return {
    ...cluster,
    caps,
    drainOrder: cluster.drainOrder.map(member),
    wires: cluster.wires.map(({ from, to, port }) => ({
      from: member(from),
      to: member(to),
      port: local(port),
    })),
  };
}

function reboundEffects(source: Source, ctx: Context): Record<string, Effect> {
  const active = new Map<string, Effect>();
  for (const binding of ctx.caps) {
    for (const [key, op] of Object.entries(binding.operations)) {
      active.set(`${binding.id}.${key}`, { input: op.input, outcomes: op.outcomes, cap: binding.id });
    }
  }
  const effects: Record<string, Effect> = {};
  for (const [original, declared] of Object.entries(source.effects ?? {})) {
    const { action } = resolve(original, ctx.scope);
    const target = active.get(action);
    if (!(target && compatible(declared, target))) {
      throw new Error(`Participant effect does not match an active replacement: ${original}`);
    }
    effects[action] = target;
  }
  return effects;
}

function requireHostGrants(source: Source): void {
  if (source.extension || source.realmPolicy || source.requires?.length || source.resources?.length) {
    throw new Error("Declare delegation, resource and evidence grants on the exercise host");
  }
  if (source.endpoint) {
    throw new Error("Use an explicit replaceable binding for the participant endpoint");
  }
}

function inherited(name: string, source: Source, ctx: Context): Inherited & { specs: SpecMonitor[] } {
  requireHostGrants(source);
  const local = (port: string): string => {
    if (ctx.scope.sealed.has(port)) {
      throw new Error(`Participant cannot bind sealed port: ${port}`);
    }
    return ctx.scope.locals.get(port) ?? port;
  };
  const ports = (shapes: Readonly<Record<string, Shape>>): Record<string, Shape> =>
    Object.fromEntries(Object.entries(shapes).map(([key, shape]) => [local(key), shape]));
  const effects = reboundEffects(source, ctx);
  const requiredReceipts = source.requiredReceipts?.map(({ action, outcome }) => {
    const target = resolve(action, ctx.scope);
    const binding = ctx.caps.find((cap) => cap.id === target.cap);
    const operation = binding?.operations[target.action.slice(target.cap.length + 1)];
    if (!(operation && Object.hasOwn(operation.outcomes, outcome))) {
      throw new Error(`Missing required replacement receipt: ${action} → ${outcome}`);
    }
    return { action: target.action, outcome };
  });
  const scopes = source.scopes?.map((scope) => ({
    ...scope,
    id: `${name}.${scope.id}`,
    events: scope.events.map(local),
  }));
  const specs = (source.specs ?? []).map((monitor) => monitorFor(monitor, name, local));
  const clusters = source.clusters?.map((cluster) => clusterFor(cluster, ctx, local));
  return {
    specs,
    ...(requiredReceipts && { requiredReceipts }),
    ...(source.members && { members: source.members }),
    ...(source.schemas && { schemas: source.schemas }),
    ...(source.emits && { emits: ports(source.emits) }),
    ...(source.awakeables && { awakeables: ports(source.awakeables) }),
    ...(Object.keys(effects).length > 0 && { effects }),
    ...(scopes && { scopes }),
    ...(clusters && { clusters }),
    ...(source.mode && { mode: source.mode }),
    ...(source.policy && { policy: source.policy }),
    ...(source.limit !== undefined && { limit: source.limit + 1 }),
    ...(source.timeoutMs !== undefined && { timeoutMs: source.timeoutMs }),
  };
}

export type { Inherited };
export { inherited };
