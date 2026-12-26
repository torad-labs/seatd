import type { Controller, Effect, Endpoint, Exit, Reducer, Scalar, Shape, Source } from "./program.types.ts";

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

function scopedExit(part: Fragment, exit: Exit): Exit {
  if (exit.kind === "stop") {
    return exit;
  }
  const reads: Record<string, string> = {};
  for (const [field, key] of Object.entries(exit.reads).toSorted(byKey)) {
    reads[identity(field)] = local(part, key);
  }
  return { ...exit, reads };
}

function control(part: Fragment, rule: Controller): Controller {
  const id = qualify(part.instance, rule.id);
  const { intent } = rule;
  if (intent.kind !== "choose") {
    return { ...rule, id, intent: scopedExit(part, intent) };
  }
  return {
    ...rule,
    id,
    intent: {
      ...intent,
      field: local(part, intent.field),
      yes: scopedExit(part, intent.yes),
      no: scopedExit(part, intent.no),
    },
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

function endpointKey(endpoint: Endpoint): string {
  return JSON.stringify(endpoint, (_key: string, value: unknown) => {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).toSorted(byKey));
    }
    return value;
  });
}

function sharedEndpoint(parts: readonly Fragment[]): Pick<Source, "endpoint"> {
  let endpoint: Endpoint | undefined;
  for (const { instance, source } of parts) {
    if (source.endpoint) {
      const next = { ...source.endpoint, actions: source.endpoint.actions.toSorted() };
      if (endpoint && endpointKey(endpoint) !== endpointKey(next)) {
        throw new Error(`${instance}: conflicting fragment endpoint`);
      }
      endpoint = next;
    }
  }
  if (endpoint) {
    return { endpoint };
  }
  return {};
}

/** Public events, actions and payload fields keep their contract names. All private keys gain one path. */
function compose(name: string, parts: readonly Fragment[]): Source {
  const scopes = ordered(parts);
  const ids = new Set<string>();
  const initial: Record<string, Scalar> = {};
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
    ...sharedEndpoint(scopes),
  };
}

export type { EffectPort, EventPort, Fragment };
export { compose, effectPort, fragment };
