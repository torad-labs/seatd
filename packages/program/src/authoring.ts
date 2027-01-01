import { type Action, type Binding, type EventRef, eventName, type Port } from "./bindings.ts";
import type { Capability, ClusterSpec, MonitorStateSpec, SpecMonitor } from "./capabilities.types.ts";
import { agreement, declarations, dictionary, union } from "./declarations.policy.ts";
import type { Expr, Fields } from "./expr.policy.ts";
import { compareKey, type SchemaRegistry, type Shape } from "./field-schema.policy.ts";
import type { ActionRetrySpec, Effect, Source } from "./program-data.types.ts";
import type { Controller, ControllerIntent, Exit, Reducer } from "./program-intents.types.ts";

interface Signature<T> {
  readonly id?: string;
  readonly when: string | Port<T>;
  readonly reads?: readonly string[];
  readonly requests?: readonly Action<never, string | undefined>[];
  readonly emits?: readonly EventRef[];
  readonly chooses?: readonly (string | (Port & { readonly accepted?: Port }))[];
  readonly wakes?: readonly EventRef[];
  readonly attaches?: readonly EventRef[];
  readonly stops?: readonly string[];
  /** Successful custom labels are opt-in. The stops list is an unordered permission set. */
  readonly successStops?: readonly string[];
}
interface Context<S = Fields> {
  readonly state: S;
  awakeable(
    port: EventRef,
    options: ({ deadlineMs: number } | { deadline: string }) & { onExpire: Exit | string },
  ): string;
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
interface MonitorDefinition extends Omit<SpecMonitor, "name" | "observes" | "states"> {
  readonly observes: readonly EventRef[];
  readonly states: Readonly<
    Record<
      string,
      Omit<MonitorStateSpec, "on"> & {
        readonly on?: Readonly<
          Record<
            string,
            | NonNullable<MonitorStateSpec["on"]>[string]
            | ((event: Fields, state: Fields) => string | { to: string; state: Fields })
          >
        >;
      }
    >
  >;
}
function emit<T>(_port: Port<T> | string, _event: T): Exit {
  throw new Error("Lower emit at build time");
}
function stop(_name: string, _evidence?: unknown): Exit {
  throw new Error("Lower stop at build time");
}
/** A view can narrow this finite menu, never create a new destination or action. */
function movePort(
  name: string,
  accepted: Port,
  moves: readonly string[],
): Port & {
  readonly accepted: Port;
  offer(): ControllerIntent;
} {
  if (accepted.schema.move !== "string" || new Set(moves).size !== moves.length) {
    throw new Error(`${name}: expected distinct moves and a string move field`);
  }
  const options = Object.fromEntries(
    moves.map((move): [string, Exit] => {
      const payload = Object.fromEntries(
        Object.keys(accepted.schema).map((key): [string, Expr] => {
          if (key === "move") {
            return [key, { op: "lit", value: move }];
          }
          return [key, { op: "event", path: [key] }];
        }),
      );
      return [move, { kind: "emit", port: accepted.name, payload }];
    }),
  );
  return {
    name,
    schema: {},
    accepted,
    offer: () => ({ kind: "choose", port: name, context: [], fromView: true, options }),
  };
}

function choose(
  _port: EventRef,
  _options:
    | { context: readonly string[]; options: Readonly<Record<string, Exit>>; defaultOption?: string }
    | { context: { readonly moves: readonly string[] }; options: readonly string[] },
): ControllerIntent {
  throw new Error("Lower choose at build time");
}
function attach(_port: EventRef, _payload?: Fields): Exit {
  throw new Error("Lower attach at build time");
}
function awakeable(_port: EventRef, _options: { deadlineMs: number; onExpire: Exit }): Exit {
  throw new Error("Lower awakeable at build time");
}
function delay(_duration: number | string, _after: Exit): Exit {
  throw new Error("Lower delay at build time");
}

function declaredPorts(sig: Signature<unknown>): { emissions: EventRef[]; ports: Record<string, Shape> } {
  const ports: Record<string, Shape> = {};
  const emissions = [...(sig.emits ?? [])];
  for (const ref of sig.chooses ?? []) {
    if (typeof ref !== "string" && ref.accepted) {
      emissions.push(ref.accepted);
    }
  }
  for (const ref of [...emissions, ...(sig.wakes ?? [])]) {
    if (typeof ref !== "string") {
      ports[ref.name] = ref.schema;
    }
  }
  return { emissions, ports };
}
function controller(sig: Signature<unknown>, intent: ControllerIntent): AuthoredRule {
  const when = eventName(sig.when);
  const { emissions, ports } = declaredPorts(sig);
  return {
    id: sig.id ?? `on.${when}`,
    when,
    intent,
    ...(sig.reads && { reads: sig.reads }),
    ...(sig.stops && { stops: sig.stops }),
    ...(sig.requests && { requests: sig.requests.map((action) => action.key) }),
    ...(emissions.length > 0 && { emits: emissions.map(eventName) }),
    ...(sig.chooses && { chooses: sig.chooses.map(eventName) }),
    ...(sig.wakes && { wakes: sig.wakes.map(eventName) }),
    ...(sig.attaches && { attaches: sig.attaches.map(eventName) }),
    ...(Object.keys(ports).length > 0 && { ports }),
  };
}

function monitorState(state: MonitorDefinition["states"][string]): MonitorStateSpec {
  const { on: transitions, ...rest } = state;
  if (!transitions) {
    return rest;
  }
  const rows: Record<string, NonNullable<MonitorStateSpec["on"]>[string]> = {};
  for (const [event, target] of Object.entries(transitions)) {
    if (typeof target === "function") {
      throw new Error("Compile typed monitors with buildProgram");
    }
    rows[event] = target;
  }
  return { ...rest, on: rows };
}

function declareCapability(member: Capability | Binding, effects: Record<string, Effect>): Capability {
  if (!("declaration" in member)) {
    return member;
  }
  for (const [key, op] of Object.entries(member.operations)) {
    const retry: ActionRetrySpec | undefined = op.retry;
    const { onProviderLost } = op;
    effects[`${member.id}.${key}`] = {
      input: op.input,
      outcomes: op.outcomes,
      cap: member.id,
      ...(retry !== undefined && { retry }),
      ...(onProviderLost !== undefined && { onProviderLost }),
    };
  }
  return member.declaration;
}
function mergeDistinct(target: object, source: object, kind: string): void {
  for (const key of Object.keys(source)) {
    if (Object.hasOwn(target, key)) {
      throw new Error(`Duplicate cluster ${kind}: ${key}`);
    }
  }
  Object.assign(target, source);
}
interface CollectedRules {
  state: Fields;
  controls: Controller[];
  patches: Reducer[];
  emits: Record<string, Shape>;
  awakeables: Record<string, Shape>;
}
function addControl(rule: AuthoredRule, result: CollectedRules): void {
  const { ports, ...control } = rule;
  for (const key of rule.emits ?? []) {
    result.emits = dictionary("emission", [result.emits, { [key]: ports?.[key] ?? result.emits[key] ?? {} }]);
  }
  for (const key of rule.wakes ?? []) {
    result.awakeables = dictionary("awakeable", [
      result.awakeables,
      { [key]: ports?.[key] ?? result.awakeables[key] ?? {} },
    ]);
  }
  result.controls.push(control);
}
function collectRules({
  initial,
  reducers,
  rules,
  metadata,
  units,
}: {
  initial: Fields;
  reducers: readonly Reducer[];
  rules: Definition["rules"];
  metadata: Pick<Source, "emits" | "awakeables">;
  units: readonly Unit[];
}): CollectedRules {
  const emits: Record<string, Shape> = { ...metadata.emits };
  const awakeables: Record<string, Shape> = { ...metadata.awakeables };
  const controls: Controller[] = [];
  const patches = [...reducers];
  const state = { ...initial };
  for (const unit of units) {
    mergeDistinct(state, unit.initial, "state");
    controls.push(...unit.rules);
    patches.push(...unit.reducers);
  }
  const result: CollectedRules = { state, controls, patches, emits, awakeables };
  for (const rule of rules) {
    if ("patch" in rule) {
      patches.push(rule);
    } else {
      addControl(rule, result);
    }
  }
  return result;
}
function clusterSpecs(member: ClusterSpec | Unit): readonly ClusterSpec[] {
  if ("spec" in member) {
    return member.clusters ?? [];
  }
  return [member];
}

function assemble(def: Definition): Source {
  const { caps = [], clusters = [], rules, initial = {}, reducers = [], ...base } = def;
  const { policy: _policy, policies: _policies, ...restBase } = base;
  const units = clusters
    .filter((member): member is Unit => "spec" in member)
    .toSorted((a, b) => compareKey(a.spec.name, b.spec.name));
  const effects: Record<string, Effect> = {};
  let bindingSchemas: SchemaRegistry = {};
  const owned = caps.map((member) => {
    const local: Record<string, Effect> = {};
    const cap = declareCapability(member, local);
    Object.assign(effects, dictionary("effect", [effects, local]));
    if ("declaration" in member && member.schemas !== undefined) {
      bindingSchemas = dictionary("schema", [bindingSchemas, member.schemas]);
    }
    return cap;
  });
  const metadata = declarations([
    base,
    { effects, ...(Object.keys(bindingSchemas).length > 0 && { schemas: bindingSchemas }) },
    ...units,
  ]);
  const allCaps = union("capability", [...owned, ...units.flatMap((u) => u.caps ?? [])], (m) => m.id);
  const allClusters = union("cluster", clusters.flatMap(clusterSpecs), (e) => e.name).toSorted((a, b) =>
    compareKey(a.name, b.name),
  );
  const endpoint = agreement("endpoint", [def.endpoint, ...units.map((unit) => unit.endpoint)]);
  const { state, controls, patches, emits, awakeables } = collectRules({
    initial,
    reducers,
    rules,
    metadata,
    units,
  });
  return {
    ...restBase,
    ...metadata,
    ...(def.limit !== undefined && { limit: def.limit }),
    ...(def.timeoutMs !== undefined && { timeoutMs: def.timeoutMs }),
    initial: state,
    rules: controls,
    reducers: patches,
    ...(endpoint !== undefined && { endpoint }),
    ...(allCaps.length > 0 && { caps: allCaps }),
    ...(allClusters.length > 0 && { clusters: allClusters }),
    ...(Object.keys(emits).length > 0 && { emits }),
    ...(Object.keys(awakeables).length > 0 && { awakeables }),
  };
}

export type { AuthoredRule, Context, Definition, MonitorDefinition, Signature, Unit };
export { assemble, attach, awakeable, choose, controller, delay, emit, monitorState, movePort, stop };
