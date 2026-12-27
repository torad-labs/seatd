import {
  agreement,
  canonical as canonicalJson,
  compare,
  declarations as metadata,
  union,
} from "./declarations.policy.ts";
import { scopedController, scopedReducer } from "./fragment-scope.policy.ts";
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
} from "./program-data.types.ts";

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

function positioned<T extends Controller | Reducer>(declaration: T, build: () => T): T {
  try {
    return build();
  } catch (error) {
    const marker = Object.entries(declaration).find(([key]) => key.startsWith("__source_"))?.[1];
    if (typeof marker !== "string" || !(error instanceof Error)) throw error;
    throw new Error(marker + ": " + error.message, { cause: error });
  }
}
function control(part: Fragment, rule: Controller): Controller {
  return positioned(rule, () =>
    scopedController(rule, {
      qualify: (key: string) => qualify(part.instance, key),
      identity,
      local: (key: string) => local(part, key),
    }),
  );
}

function writer(part: Fragment, reducer: Reducer): Reducer {
  return positioned(reducer, () =>
    scopedReducer(reducer, {
      qualify: (key: string) => qualify(part.instance, key),
      local: (key: string) => local(part, key),
    }),
  );
}

function byKey([left]: readonly [string, unknown], [right]: readonly [string, unknown]): -1 | 0 | 1 {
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

function terminates(intent: ControllerIntent): boolean {
  switch (intent.kind) {
    case "stop":
      return true;
    case "match":
      return intent.branches.some((branch) => terminates(branch.intent));
    case "choose":
      if ("options" in intent) {
        return Object.values(intent.options).some(terminates);
      }
      return terminates(intent.yes) || terminates(intent.no);
    case "awakeable":
      return terminates(intent.onExpire);
    case "request":
      return intent.reply !== undefined && terminates(intent.reply.wake);
    default:
      return false;
  }
}

function fragmentMetadata(parts: readonly Fragment[]): ReturnType<typeof metadata> {
  const sources = parts.map((part) => {
    const { policy } = part.source;
    if (!policy) {
      return part.source;
    }
    return {
      ...part.source,
      policy: {
        ...policy,
        rule: qualify(part.instance, policy.rule),
        visible: policy.visible.map((key) => local(part, key)),
      },
    };
  });
  const clusters = union(
    "cluster",
    parts.flatMap((part) =>
      (part.source.clusters ?? []).map((cluster) => ({
        ...cluster,
        ...(cluster.ruleIds && { ruleIds: cluster.ruleIds.map((id) => qualify(part.instance, id)) }),
      })),
    ),
    (entry) => entry.name,
  );
  const limit = agreement(
    "request limit",
    sources.map((source) => ("spec" in source ? undefined : source.limit)),
  );
  const timeoutMs = agreement(
    "timeout",
    sources.map((source) => ("spec" in source ? undefined : source.timeoutMs)),
  );
  return {
    ...metadata(sources),
    ...(clusters.length > 0 && { clusters }),
    ...(limit !== undefined && { limit }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
}

/** A library returns evidence. Only an explicitly selected host fragment can end the enclosing run. */
function compose(
  name: string,
  parts: readonly Fragment[],
  options: { readonly terminals?: readonly string[] } = {},
): Source {
  const scopes = ordered(parts);
  const ids = new Set<string>();
  const initial: Record<string, StateValue> = {};
  const rules: Controller[] = [];
  const reducers: Reducer[] = [];
  for (const part of scopes) {
    for (const [key, value] of Object.entries(part.source.initial).toSorted(byKey)) {
      initial[qualify(part.instance, key)] = value;
    }
    const controls = part.source.rules.map((rule) => control(part, rule));
    if (!options.terminals?.includes(part.instance)) {
      const abort = controls.find((rule) => terminates(rule.intent));
      if (abort) {
        throw new Error(
          abort.id +
            ": hidden terminal in fragment; return domain evidence or have the host grant terminal ownership",
        );
      }
    }
    rules.push(...controls);
    reducers.push(...part.source.reducers.map((row) => writer(part, row)));
  }
  return {
    name: identity(name),
    initial,
    rules: declarations(rules, ids),
    reducers: declarations(reducers, ids),
    ...mergedCapabilities(scopes),
    ...fragmentMetadata(scopes),
  };
}

export type { EffectPort, EventPort, Fragment };
export { compose, effectPort, fragment };
