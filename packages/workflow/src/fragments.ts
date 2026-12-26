import type {
  Capability,
  Controller,
  ControllerIntent,
  Effect,
  Endpoint,
  Exit,
  Reducer,
  Shape,
  Source,
  StateValue,
} from "./program.types.ts";

/** A named snapshot of local declarations, not a second program entry point. */
interface Fragment {
  readonly instance: string;
  readonly source: Source;
}

type Patch<Payload extends Shape> = Readonly<Record<string, keyof Payload & string>>;
type Reads<Schema extends Effect> = { readonly [K in keyof Schema["input"]]: string };
type RequestIntent = Extract<Exit, { kind: "request" }>;

interface EventPort<Payload extends Shape> {
  readonly when: string;
  reduce(id: string, patch: Patch<Payload>): Reducer;
}

interface EffectPort<Schema extends Effect> {
  request(reads: Reads<Schema>): RequestIntent;
  result<K extends keyof Schema["outcomes"] & string>(when: K): EventPort<Schema["outcomes"][K]>;
}

/** Share public names and field types across factories. The independent objective still checks every wire. */
function effectPort<const Schema extends Effect>(action: string, schema: Schema): EffectPort<Schema> {
  return {
    request(reads: Reads<Schema>): RequestIntent {
      return { kind: "request", action, reads };
    },
    result<K extends keyof Schema["outcomes"] & string>(when: K): EventPort<Schema["outcomes"][K]> {
      if (!Object.hasOwn(schema.outcomes, when)) {
        throw new Error(`${action}: undeclared outcome ${when}`);
      }
      return {
        when,
        reduce(id: string, patch: Patch<Schema["outcomes"][K]>): Reducer {
          return { id, when, patch };
        },
      };
    },
  };
}

const token = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;

function identity(key: unknown): string {
  if (typeof key !== "string" || !token.test(key) || Object.hasOwn(Object.prototype, key)) {
    throw new Error(`Invalid fragment identity: ${key}`);
  }
  return key;
}

function fragment(instance: string, source: Source): Fragment {
  return { instance: identity(instance), source: structuredClone(source) };
}

function qualify(instance: string, key: string): string {
  return identity(`${instance}.${identity(key)}`);
}

function local(part: Fragment, key: string): string {
  if (!Object.hasOwn(part.source.initial, key)) {
    throw new Error(`${part.instance}: undeclared local state ${key}`);
  }
  return qualify(part.instance, key);
}

function scopedReads(
  part: Fragment,
  reads: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (reads === undefined) {
    return undefined;
  }
  const scoped: Record<string, string> = {};
  for (const [field, key] of Object.entries(reads).toSorted(byKey)) {
    scoped[identity(field)] = local(part, key);
  }
  return scoped;
}

function scopedExit(part: Fragment, exit: Exit): Exit {
  if (exit.kind === "stop") {
    return exit;
  }
  if (exit.kind === "awakeable") {
    return { ...exit, onExpire: scopedExit(part, exit.onExpire) };
  }
  if (exit.kind === "emit" || exit.kind === "attach") {
    const reads = scopedReads(part, exit.reads);
    return { ...exit, ...(reads !== undefined && { reads }) };
  }
  return { ...exit, reads: scopedReads(part, exit.reads) ?? {} };
}

function scopedBranchIntent(
  part: Fragment,
  intent: Exit | Extract<ControllerIntent, { kind: "choose" }>,
): Exit | Extract<ControllerIntent, { kind: "choose" }> {
  if (intent.kind !== "choose") {
    return scopedExit(part, intent);
  }
  if ("options" in intent) {
    const options: Record<string, Exit> = {};
    for (const [optKey, optExit] of Object.entries(intent.options).toSorted(byKey)) {
      options[optKey] = scopedExit(part, optExit);
    }
    return { ...intent, context: intent.context.map((key) => local(part, key)), options };
  }
  return {
    ...intent,
    field: local(part, intent.field),
    yes: scopedExit(part, intent.yes),
    no: scopedExit(part, intent.no),
  };
}

function scopedIntent(part: Fragment, intent: ControllerIntent): ControllerIntent {
  if (intent.kind === "match") {
    return {
      kind: "match",
      branches: intent.branches.map((branch) => ({
        ...branch,
        intent: scopedBranchIntent(part, branch.intent),
      })),
    };
  }
  return scopedBranchIntent(part, intent);
}

function control(part: Fragment, rule: Controller): Controller {
  return {
    ...rule,
    id: qualify(part.instance, rule.id),
    intent: scopedIntent(part, rule.intent),
  };
}

function writer(part: Fragment, reducer: Reducer): Reducer {
  const patch: Record<string, string> = {};
  for (const [key, field] of Object.entries(reducer.patch).toSorted(byKey)) {
    patch[local(part, key)] = field;
  }
  return { ...reducer, id: qualify(part.instance, reducer.id), patch };
}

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

function byKey([left]: readonly [string, unknown], [right]: readonly [string, unknown]): Order {
  return compare(left, right);
}

function unique(keys: Set<string>, key: string, options: { kind: string }): void {
  if (keys.has(key)) {
    throw new Error(`Duplicate fragment ${options.kind}: ${key}`);
  }
  keys.add(key);
}

function ordered(parts: readonly Fragment[]): Fragment[] {
  const instances = new Set<string>();
  for (const part of parts) {
    unique(instances, identity(part.instance), { kind: "instance" });
  }
  for (const { instance } of parts) {
    const segments = instance.split(".");
    while (segments.length > 1) {
      segments.pop();
      if (instances.has(segments.join("."))) {
        throw new Error(`Overlapping fragment instance: ${instance}`);
      }
    }
  }
  return parts.toSorted((left, right) => compare(left.instance, right.instance));
}

function declarations<T extends Controller | Reducer>(rows: T[], ids: Set<string>): T[] {
  const events = new Set<string>();
  for (const row of rows) {
    unique(ids, row.id, { kind: "rule id" });
    unique(events, row.when, { kind: "event owner" });
  }
  return rows.toSorted((left, right) => compare(left.id, right.id));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key: string, entry: unknown) => {
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      return Object.fromEntries(Object.entries(entry).toSorted(byKey));
    }
    return entry;
  });
}

function registerDistinctEndpoints(
  distinctEndpoints: readonly Endpoint[],
  capsById: Map<string, Capability>,
): void {
  for (const ep of distinctEndpoints) {
    const { id } = ep.template;
    let kind: "transform-wasm" | "pipe-tool" = "pipe-tool";
    if (ep.confinement?.provider === "wasm-v1") {
      kind = "transform-wasm";
    }
    const nextCap: Capability = { id, kind, mode: "exclusive", endpoint: ep };
    const existing = capsById.get(id);
    if (existing && canonicalJson(existing) !== canonicalJson(nextCap)) {
      throw new Error(`Conflicting capability endpoint id: ${id}`);
    }
    capsById.set(id, nextCap);
  }
}

function mergePartCaps(
  instance: string,
  caps: readonly Capability[] | undefined,
  capsById: Map<string, Capability>,
): void {
  for (const capability of caps ?? []) {
    const existing = capsById.get(capability.id);
    if (existing && canonicalJson(existing) !== canonicalJson(capability)) {
      throw new Error(`${instance}: conflicting capability ${capability.id}`);
    }
    capsById.set(capability.id, capability);
  }
}

/** Merge endpoints and capabilities across fragments without rejecting distinct multi-endpoint caps. */
function mergedCapabilities(parts: readonly Fragment[]): Pick<Source, "endpoint" | "caps"> {
  const endpointsByKey = new Map<string, Endpoint>();
  const capsById = new Map<string, Capability>();
  for (const { instance, source } of parts) {
    if (source.endpoint) {
      const normalized: Endpoint = { ...source.endpoint, actions: source.endpoint.actions.toSorted() };
      endpointsByKey.set(canonicalJson(normalized), normalized);
    }
    mergePartCaps(instance, source.caps, capsById);
  }
  const distinctEndpoints = [...endpointsByKey.values()];
  let soleEndpoint: Endpoint | undefined;
  if (distinctEndpoints.length === 1) {
    [soleEndpoint] = distinctEndpoints;
  }
  if (soleEndpoint !== undefined && capsById.size === 0) {
    return { endpoint: soleEndpoint };
  }
  if (distinctEndpoints.length > 1) {
    registerDistinctEndpoints(distinctEndpoints, capsById);
  }
  const caps = [...capsById.values()].toSorted((a, b) => compare(a.id, b.id));
  return { ...(soleEndpoint !== undefined && { endpoint: soleEndpoint }), ...(caps.length > 0 && { caps }) };
}

/** Public events, actions and payload fields keep their contract names. All private keys gain one path. */
function compose(name: string, parts: readonly Fragment[]): Source {
  const scopes = ordered(parts);
  const ids = new Set<string>();
  const initial: Record<string, StateValue> = {};
  const rules: Controller[] = [];
  const reducers: Reducer[] = [];
  for (const part of scopes) {
    for (const [key, value] of Object.entries(part.source.initial).toSorted(byKey)) {
      initial[qualify(part.instance, key)] = value;
    }
    rules.push(...part.source.rules.map((rule) => control(part, rule)));
    reducers.push(...part.source.reducers.map((row) => writer(part, row)));
  }
  return {
    name: identity(name),
    initial,
    rules: declarations(rules, ids),
    reducers: declarations(reducers, ids),
    ...mergedCapabilities(scopes),
  };
}

export type { EffectPort, EventPort, Fragment };
export { compose, effectPort, fragment };
