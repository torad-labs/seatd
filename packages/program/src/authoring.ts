import { type Action, type Binding, type EventRef, eventName, type Port } from "./bindings.ts";
import type { Capability, ClusterSpec, MonitorStateSpec, SpecMonitor } from "./capabilities.types.ts";
import type { Fields } from "./expr.policy.ts";
import type { Controller, ControllerIntent, Exit, Reducer } from "./program-intents.types.ts";
import type { Effect, Source } from "./program.types.ts";
import type { Shape } from "./schema-v2.policy.ts";

interface Signature<T> {
  readonly id?: string;
  readonly when: string | Port<T>;
  readonly reads?: readonly string[];
  readonly requests?: readonly Action[];
  readonly emits?: readonly EventRef[];
  readonly chooses?: readonly EventRef[];
  readonly wakes?: readonly EventRef[];
  readonly attaches?: readonly EventRef[];
  readonly stops?: readonly string[];
}
interface Context {
  readonly state: Fields;
  readonly awakeable: typeof awakeable;
}
interface AuthoredRule extends Controller {
  readonly ports?: Readonly<Record<string, Shape>>;
}
interface Unit extends Source {
  readonly spec: ClusterSpec;
}
interface Definition extends Omit<Source, "caps" | "clusters" | "initial" | "reducers" | "rules"> {
  readonly caps?: readonly (Capability | Binding)[];
  readonly clusters?: readonly (ClusterSpec | Unit)[];
  readonly initial?: Fields;
  readonly reducers?: readonly Reducer[];
  readonly rules: readonly (AuthoredRule | Reducer)[];
}
interface MonitorDefinition extends Omit<SpecMonitor, "observes" | "states"> {
  readonly observes: readonly EventRef[];
  readonly states: Readonly<
    Record<
      string,
      Omit<MonitorStateSpec, "on"> & {
        readonly on?: Readonly<
          Record<
            string,
            | NonNullable<MonitorStateSpec["on"]>[string]
            | ((data: Fields, state: Fields) => string | { to: string; state: Fields })
          >
        >;
      }
    >
  >;
}
function emit<T>(_port: Port<T> | string, _data: T): Exit {
  throw new Error("Lower emit at build time");
}
function stop(_name: string, _evidence?: unknown): Exit {
  throw new Error("Lower stop at build time");
}
function choose(
  _port: EventRef,
  _options: { context: readonly string[]; options: Readonly<Record<string, Exit>>; defaultOption?: string },
): ControllerIntent {
  throw new Error("Lower choose at build time");
}
function attach(_port: EventRef, _payload?: Fields): Exit {
  throw new Error("Lower attach at build time");
}
function awakeable(_port: EventRef, _options: { deadlineMs: number; onExpire: Exit }): Exit {
  throw new Error("Lower awakeable at build time");
}

function controller(sig: Signature<unknown>, intent: ControllerIntent): AuthoredRule {
  const when = eventName(sig.when);
  const ports: Record<string, Shape> = {};
  for (const ref of [...(sig.emits ?? []), ...(sig.wakes ?? [])])
    if (typeof ref !== "string") ports[ref.name] = ref.schema;
  return {
    id: sig.id ?? "on." + when,
    when,
    intent,
    ...(sig.reads && { reads: sig.reads }),
    ...(sig.stops && { stops: sig.stops }),
    ...(sig.requests && { requests: sig.requests.map((action) => action.key) }),
    ...(sig.emits && { emits: sig.emits.map(eventName) }),
    ...(sig.chooses && { chooses: sig.chooses.map(eventName) }),
    ...(sig.wakes && { wakes: sig.wakes.map(eventName) }),
    ...(sig.attaches && { attaches: sig.attaches.map(eventName) }),
    ...(Object.keys(ports).length && { ports }),
  };
}

function assemble(def: Definition): Source {
  const {
    caps = [],
    clusters = [],
    rules,
    initial = {},
    reducers = [],
    specs = [],
    scopes = [],
    ...base
  } = def;
  const units = clusters.filter((item): item is Unit => "spec" in item);
  const effects: Record<string, Effect> = {};
  const declarations = caps.map((item) => {
    if (!("declaration" in item)) return item;
    for (const [key, op] of Object.entries(item.operations))
      effects[item.id + "." + key] = { input: op.input, outcomes: op.outcomes, cap: item.id };
    return item.declaration;
  });
  const allCaps = [...declarations, ...units.flatMap((unit) => unit.caps ?? [])];
  const allSpecs = [...specs, ...units.flatMap((unit) => unit.specs ?? [])];
  const allScopes = [...scopes, ...units.flatMap((unit) => unit.scopes ?? [])];
  const emits: Record<string, Shape> = {};
  const awakeables: Record<string, Shape> = {};
  const controls: Controller[] = [];
  const patches = [...reducers];
  const state = { ...initial };
  for (const unit of units) {
    for (const name of Object.keys(unit.initial))
      if (Object.hasOwn(state, name)) throw new Error("Duplicate cluster state: " + name);
    for (const action of Object.keys(unit.effects ?? {}))
      if (Object.hasOwn(effects, action)) throw new Error("Duplicate cluster action: " + action);
    Object.assign(state, unit.initial);
    Object.assign(effects, unit.effects);
    Object.assign(emits, unit.emits);
    Object.assign(awakeables, unit.awakeables);
    controls.push(...unit.rules);
    patches.push(...unit.reducers);
  }
  for (const rule of rules) {
    if ("patch" in rule) {
      patches.push(rule);
      continue;
    }
    const { ports, ...control } = rule;
    for (const key of rule.emits ?? []) emits[key] = ports?.[key] ?? {};
    for (const key of rule.wakes ?? []) awakeables[key] = ports?.[key] ?? {};
    controls.push(control);
  }
  return {
    ...base,
    initial: state,
    rules: controls,
    reducers: patches,
    ...(allCaps.length && { caps: allCaps }),
    ...(clusters.length && {
      clusters: clusters.flatMap((item) => ("spec" in item ? (item.clusters ?? []) : [item])),
    }),
    ...(allSpecs.length && { specs: allSpecs }),
    ...(allScopes.length && { scopes: allScopes }),
    ...(Object.keys(effects).length && { effects }),
    ...(Object.keys(emits).length && { emits }),
    ...(Object.keys(awakeables).length && { awakeables }),
  };
}
export type { AuthoredRule, Context, Definition, MonitorDefinition, Signature, Unit };
export { assemble, attach, awakeable, choose, controller, emit, stop };
