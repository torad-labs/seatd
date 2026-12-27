import type {
  Endpoint,
  EndpointCapability,
  RealmPolicy,
  ServiceCapability,
  StreamCapability,
} from "./capability-data.types.ts";
import type { Shape } from "./field-schema.policy.ts";
import { validateCodes } from "./native-outcomes.policy.ts";
import type { RequestIntent, RequestOptions } from "./program-intents.types.ts";
import { type BindingRule, bindingRules } from "./signal-profile.policy.ts";
import { type StdioMapping, stdioFor } from "./stdio.policy.ts";

interface Port<T = unknown> {
  readonly name: string;
  readonly schema: Shape;
  readonly payload?: T;
  readonly owner?: string;
}

function port<T = unknown>(name: string, schema: Shape = {}): Port<T> {
  return { name, schema };
}

type EventRef = string | Port;
function eventName(ref: EventRef): string {
  if (typeof ref === "string") {
    return ref;
  }
  return ref.name;
}

interface Operation {
  readonly exitCodes?: Readonly<Record<string, string>>;
  readonly stdio?: StdioMapping;
  readonly input: Shape;
  readonly outcomes: Readonly<Record<string, Shape>>;
  readonly success?: string;
  readonly failure?: string;
}
type Operations = Readonly<Record<string, Operation>>;
type Input<S extends Shape> = {
  [K in keyof S]: S[K] extends "string"
    ? string
    : S[K] extends "number"
      ? number
      : S[K] extends "boolean"
        ? boolean
        : unknown;
};
interface Action<T = never> {
  (input: T, options?: RequestOptions): RequestIntent;
  readonly key: string;
  readonly owner: string;
  readonly input: Shape;
}
type Actions<A extends Operations> = {
  [K in keyof A]: Action<string extends keyof A ? never : Input<A[K]["input"]>>;
};
interface Launch {
  readonly cmd?: string | readonly string[];
  readonly argv?: readonly string[];
  readonly cwd?: string;
  readonly io?: "stdio" | "jsonl" | "pty" | "agent";
  readonly workspace?: "isolated" | "shared";
  readonly mode?: "exclusive" | "partitioned";
  readonly sandbox?: { readonly profile: string; readonly deniedPaths?: readonly string[] };
  readonly adapter?: string;
  readonly cleanupMs?: number;
  readonly catalog?: Endpoint["catalog"];
  readonly dependsOn?: readonly string[];
  readonly signals?: readonly BindingRule[];
  readonly realmPolicy?: RealmPolicy;
}
interface Binding<A extends Operations = Operations> {
  readonly id: string;
  readonly actions: Actions<A>;
  readonly ports?: Readonly<Record<string, Port>>;
  readonly declaration: EndpointCapability | ServiceCapability;
  readonly operations: A;
}
function handles<A extends Operations>(id: string, operations: A): Actions<A>;
function handles(id: string, operations: Operations): Record<string, Action> {
  const actions: Record<string, Action> = {};
  for (const [name, op] of Object.entries(operations)) {
    actions[name] = Object.assign(
      (): never => {
        throw new Error("Action calls must be lowered at build time");
      },
      { key: `${id}.${name}`, owner: id, input: op.input },
    );
  }
  return actions;
}

function portsFor(id: string, operations: Operations): Record<string, Port> {
  const ports: Record<string, Port> = {};
  for (const [name, operation] of Object.entries(operations)) {
    ports[name] = { owner: id, name, schema: operation.input };
    for (const [key, schema] of Object.entries(operation.outcomes)) {
      ports[key] = { owner: id, name: key, schema };
    }
  }
  return ports;
}

const defaultCleanupMs = 5000;
function endpointOutcomes(operations: Operations, nativeStdio: boolean): NonNullable<Endpoint["outcomes"]> {
  const outcomes: Record<string, NonNullable<Endpoint["outcomes"]>[string]> = {};
  for (const [action, op] of Object.entries(operations)) {
    const names = Object.keys(op.outcomes);
    const success = op.success ?? names[0];
    const failure = op.failure ?? names[1];
    const { exitCodes } = op;
    if (exitCodes !== undefined) {
      if (!nativeStdio) throw new Error(action + ": exit codes require native stdio");
      validateCodes(exitCodes, op.outcomes, action);
    }
    if (success && failure) {
      outcomes[action] = { success, failure, ...(exitCodes && { exitCodes }) };
    }
  }
  return outcomes;
}
function catalogFor(config: Launch, adapter: string): Endpoint["catalog"] {
  const io = config.io ?? "stdio";
  if (config.adapter === undefined && io === "agent") {
    return { adapter: "agent-turn:acp", revision: "3" };
  }
  if (config.adapter === undefined && (io === "stdio" || io === "jsonl")) {
    return { adapter: `seatd:${io}`, revision: "1" };
  }
  return { adapter, revision: "1" };
}
function buildEndpoint(id: string, config: Launch, operations: Operations): Endpoint {
  const cmd = config.cmd ?? config.argv;
  if (!cmd) {
    throw new Error(`${id}: missing cmd`);
  }
  const io = config.io ?? "stdio";
  const adapter =
    config.adapter ?? { stdio: "stdio", jsonl: "jsonl", agent: "pipe-agent:acp", pty: "terminal" }[io];
  const outcomes = endpointOutcomes(operations, io === "stdio" && config.adapter === undefined);
  let argv = cmd;
  if (typeof argv === "string") {
    argv = [argv];
  }
  return {
    template: {
      id,
      argv,
      cwd: config.cwd ?? process.cwd(),
      workspace: config.workspace ?? "isolated",
      adapter,
      ...(config.adapter === undefined && { io }),
      ...(config.realmPolicy && { realmPolicy: config.realmPolicy }),
    },
    catalog: config.catalog ?? catalogFor(config, adapter),
    actions: Object.keys(operations),
    ...stdioFor(operations, io === "stdio" && config.adapter === undefined),
    cleanupMs: config.cleanupMs ?? defaultCleanupMs,
    ...(Object.keys(outcomes).length > 0 && { outcomes }),
    ...(config.sandbox && { confinement: { provider: "isolate", ...config.sandbox } }),
    ...(config.signals !== undefined && { signals: bindingRules(id, config.signals, operations) }),
  };
}
type Connected<A extends Operations> = Binding<A> & { readonly ports: Readonly<Record<string, Port>> };
function executable<const A extends Operations>(
  id: string,
  config: Launch & { readonly actions: A },
): Connected<A> {
  const provider = buildEndpoint(id, config, config.actions);
  const kind = { agent: "pipe-agent", pty: "terminal", stdio: "pipe-tool", jsonl: "pipe-tool" } as const;
  return {
    id,
    ports: portsFor(id, config.actions),
    actions: handles(id, config.actions),
    operations: config.actions,
    declaration: {
      id,
      kind: kind[config.io ?? "stdio"],
      endpoint: provider,
      mode: config.mode ?? "exclusive",
      ...(config.dependsOn && { dependsOn: config.dependsOn }),
    },
  };
}
function endpoint(id: string, config: Omit<EndpointCapability, "id">): EndpointCapability;
function endpoint<const A extends Operations>(
  id: string,
  config: Launch & { readonly actions: A },
): Binding<A>;
function endpoint(
  id: string,
  config: Omit<EndpointCapability, "id"> | (Launch & { readonly actions: Operations }),
): EndpointCapability | Binding {
  if ("kind" in config) {
    return { id, ...config };
  }
  return executable(id, config);
}
interface ClientOptions<K> {
  readonly use: readonly K[];
  readonly namespace?: string;
  readonly snapshot?: string;
}
interface Shared<A extends Operations> extends Binding<A> {
  client<K extends keyof A & string>(name: string, options: ClientOptions<K>): Binding<Pick<A, K>>;
}
type SharedOptions<A extends Operations> = Omit<ServiceCapability, "id" | "kind" | "mode" | "actions"> &
  Launch & { readonly access: "shared"; readonly actions: A };
type ServiceOptions = Omit<ServiceCapability, "id" | "kind">;
function withStdio(provider: Endpoint | undefined, config: SharedOptions<Operations>): Endpoint | undefined {
  const { actions } = config;
  if (provider || (config.cmd ?? config.argv) === undefined) {
    const { stdio } = stdioFor(actions, provider?.template.io === "stdio");
    if (provider && stdio) {
      if (provider.stdio) {
        throw new Error("Specify stdio mappings on either the service or endpoint");
      }
      return { ...provider, stdio };
    }
  }
  return provider;
}
function serviceProvider(id: string, config: SharedOptions<Operations>): Endpoint | undefined {
  const { actions } = config;
  let provider = config.endpoint;
  provider = withStdio(provider, config);
  if (config.signals !== undefined && provider) {
    if (provider.signals !== undefined) {
      throw new Error("Specify observations on either the service or endpoint");
    }
    provider = { ...provider, signals: bindingRules(id, config.signals, actions) };
  }
  if (config.signals !== undefined && !provider && (config.cmd ?? config.argv) === undefined) {
    throw new Error("Binding observations require a provider");
  }
  if (provider === undefined && (config.cmd ?? config.argv) !== undefined) {
    provider = buildEndpoint(id, config, config.actions);
  }
  return provider;
}
function service(id: string, config: ServiceOptions): ServiceCapability;
function service<const A extends Operations>(id: string, config: SharedOptions<A>): Shared<A>;
function service(
  id: string,
  config: ServiceOptions | SharedOptions<Operations>,
): ServiceCapability | (Binding & { client(name: string, options: ClientOptions<string>): Binding }) {
  if (!("access" in config)) {
    return { id, kind: "service", ...config };
  }
  const { actions } = config;
  const provider = serviceProvider(id, config);
  function bind(name: string, options: ClientOptions<string>): Binding {
    const operations: Record<string, Operation> = {};
    for (const action of options.use) {
      const op = actions[action];
      if (!op) {
        throw new Error(`${id}: unknown service action ${action}`);
      }
      operations[action] = op;
    }
    return {
      id: name,
      ports: portsFor(name, operations),
      actions: handles(name, operations),
      operations,
      declaration: {
        kind: "service",
        id: name,
        serviceId: id,
        mode: "shared-service",
        revision: config.revision,
        capacity: config.capacity,
        queue: config.queue,
        actions: options.use,
        ...(provider && { endpoint: provider }),
        ...(options.namespace !== undefined && { namespace: options.namespace }),
        ...(options.snapshot !== undefined && { snapshot: options.snapshot }),
        ...(config.dependsOn && { dependsOn: config.dependsOn }),
      },
    };
  }
  return { ...bind(id, { use: Object.keys(config.actions) }), client: bind };
}
function stream(
  id: string,
  config: Omit<StreamCapability, "id" | "kind" | "mode" | "events"> & {
    readonly events: readonly EventRef[];
  },
): StreamCapability {
  return { id, kind: "daemon-stream", mode: "observe", ...config, events: config.events.map(eventName) };
}
const cap: {
  program: typeof executable;
  endpoint: typeof endpoint;
  service: typeof service;
  stream: typeof stream;
} = { program: executable, endpoint, service, stream };

export type { Action, Binding, EventRef, Operations, Port };
export { cap, eventName, port };
