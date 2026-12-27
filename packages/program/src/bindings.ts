import type {
  Endpoint,
  EndpointCapability,
  RealmPolicy,
  ServiceCapability,
  StreamCapability,
} from "./capabilities.types.ts";
import type { RequestIntent, RequestOptions } from "./program-intents.types.ts";
import type { Shape } from "./schema-v2.policy.ts";

interface Port<T = unknown> {
  readonly name: string;
  readonly schema: Shape;
  readonly data?: T;
  readonly owner?: string;
}

function port<T = unknown>(name: string, schema: Shape = {}): Port<T> {
  return { name, schema };
}

type EventRef = string | Port;
function eventName(ref: EventRef): string {
  return typeof ref === "string" ? ref : ref.name;
}

interface Operation {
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
  readonly signals?: readonly unknown[];
  readonly realmPolicy?: RealmPolicy;
}
interface Binding<A extends Operations = Operations> {
  readonly id: string;
  readonly actions: Actions<A>;
  readonly ports?: Readonly<Record<string, Port>>;
  readonly declaration: EndpointCapability | ServiceCapability;
  readonly operations: A;
}
function handles<A extends Operations>(id: string, operations: A): Actions<A> {
  return Object.fromEntries(
    Object.entries(operations).map(([name, op]) => {
      const key = id + "." + name;
      const action = Object.assign(
        (): never => {
          throw new Error("Action calls must be lowered at build time");
        },
        { key, owner: id, input: op.input },
      );
      return [name, action];
    }),
  ) as Actions<A>;
}

function portsFor(id: string, operations: Operations): Record<string, Port> {
  const ports: Record<string, Port> = {};
  for (const [name, operation] of Object.entries(operations)) {
    ports[name] = { owner: id, name, schema: operation.input };
    for (const [key, schema] of Object.entries(operation.outcomes))
      ports[key] = { owner: id, name: key, schema };
  }
  return ports;
}

function buildEndpoint(id: string, config: Launch, operations: Operations): Endpoint {
  const cmd = config.cmd ?? config.argv;
  if (!cmd) throw new Error(id + ": missing cmd");
  const io = config.io ?? "stdio";
  const adapter =
    config.adapter ?? { stdio: "stdio", jsonl: "jsonl", agent: "pipe-agent:acp", pty: "terminal" }[io];
  const outcomes: Record<string, { success: string; failure: string }> = {};
  for (const [action, op] of Object.entries(operations)) {
    const names = Object.keys(op.outcomes);
    const success = op.success ?? names[0];
    const failure = op.failure ?? names[1];
    if (success && failure) outcomes[action] = { success, failure };
  }
  return {
    template: {
      id,
      argv: typeof cmd === "string" ? [cmd] : cmd,
      cwd: config.cwd ?? process.cwd(),
      workspace: config.workspace ?? "isolated",
      adapter,
      ...(!config.adapter && { io }),
      ...(config.realmPolicy && { realmPolicy: config.realmPolicy }),
    },
    catalog:
      config.catalog ??
      (!config.adapter && io === "agent"
        ? { adapter: "agent-turn:acp", revision: "3" }
        : {
            adapter: !config.adapter && (io === "stdio" || io === "jsonl") ? "seatd:" + io : adapter,
            revision: "1",
          }),
    actions: Object.keys(operations),
    cleanupMs: config.cleanupMs ?? 1000,
    ...(Object.keys(outcomes).length && { outcomes }),
    ...(config.sandbox && { confinement: { provider: "isolate", ...config.sandbox } }),
    ...(config.signals && { signals: config.signals }),
  };
}
type Connected<A extends Operations> = Binding<A> & { readonly ports: Readonly<Record<string, Port>> };
function executable<const A extends Operations>(
  id: string,
  config: Launch & { readonly actions: A },
): Connected<A> {
  const endpoint = buildEndpoint(id, config, config.actions);
  const kind = config.io === "agent" ? "pipe-agent" : config.io === "pty" ? "terminal" : "pipe-tool";
  return {
    id,
    ports: portsFor(id, config.actions),
    actions: handles(id, config.actions),
    operations: config.actions,
    declaration: {
      id,
      kind,
      endpoint,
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
  return "kind" in config ? { id, ...config } : executable(id, config);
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
function service(id: string, config: ServiceOptions): ServiceCapability;
function service<const A extends Operations>(id: string, config: SharedOptions<A>): Shared<A>;
function service(
  id: string,
  config: ServiceOptions | SharedOptions<Operations>,
): ServiceCapability | Shared<Operations> {
  if (!("access" in config)) return { id, kind: "service", ...config };
  const actions = config.actions;
  const provider =
    config.endpoint ?? ((config.cmd || config.argv) && buildEndpoint(id, config, config.actions));
  function bind(name: string, options: ClientOptions<string>): Binding {
    const operations: Record<string, Operation> = {};
    for (const action of options.use) {
      const op = actions[action];
      if (!op) throw new Error(id + ": unknown service action " + action);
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
        ...(options.namespace && { namespace: options.namespace }),
        ...(options.snapshot && { snapshot: options.snapshot }),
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
const cap = { program: executable, endpoint, service, stream };
export type { Action, Binding, EventRef, Port, Operations };
export { cap, eventName, port };
