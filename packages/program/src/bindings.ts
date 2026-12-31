import { type AgentOperations, type AgentOptions, buildAgentDeclaration } from "./agent-binding.policy.ts";
import { buildSandboxConfinement } from "./agent-prompts.policy.ts";
import type {
  Endpoint,
  EndpointCapability,
  ServiceCapability,
  StreamCapability,
} from "./capability-data.types.ts";
import type { Shape } from "./field-schema.policy.ts";
import { endpointOutcomes, endpointTimeouts, withServiceTimeouts } from "./native-outcomes.policy.ts";
import type {
  Action,
  Actions,
  AgentBinding,
  Binding,
  Connected,
  EventRef,
  Launch,
  Operation,
  Operations,
  Port,
} from "./shape-payload.types.ts";
import { bindingRules } from "./signal-profile.policy.ts";
import {
  defaultCatalogFor,
  resolvedLaunchIo,
  resolveLaunchTransport,
  stdioFor,
  withServiceStdio,
} from "./stdio.policy.ts";
import {
  buildSubprogramDeclaration,
  SUBPROGRAM_OPERATIONS,
  type SubprogramActionName,
  type SubprogramOperations,
  type SubprogramOptions,
  selectSubprogramOperations,
} from "./subprogram-binding.policy.ts";

function port<T = unknown>(name: string, schema: Shape = {}): Port<T> {
  return { name, schema };
}

function eventName(ref: EventRef): string {
  if (typeof ref === "string") {
    return ref;
  }
  return ref.name;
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

function buildEndpoint(id: string, config: Launch, operations: Operations): Endpoint {
  const transport = resolveLaunchTransport(id, config);
  const outcomes = endpointOutcomes(operations, transport.isNativeStdio);
  const timeouts = endpointTimeouts(operations);
  let defaultNetwork: "inherit" | undefined;
  if (transport.io === "agent") {
    defaultNetwork = "inherit";
  }
  const confinement = buildSandboxConfinement(config.sandbox, defaultNetwork);
  return {
    template: {
      id,
      argv: transport.argv,
      cwd: config.cwd ?? process.cwd(),
      workspace: config.workspace ?? "isolated",
      adapter: transport.adapter,
      ...(transport.hasTemplateIo && { io: transport.io }),
      ...(config.realmPolicy && { realmPolicy: config.realmPolicy }),
    },
    catalog: config.catalog ?? defaultCatalogFor(transport.io, config.adapter, transport.adapter),
    actions: Object.keys(operations),
    ...stdioFor(operations, transport.isNativeStdio),
    cleanupMs: config.cleanupMs ?? defaultCleanupMs,
    ...(Object.keys(outcomes).length > 0 && { outcomes }),
    ...(Object.keys(timeouts).length > 0 && { timeouts }),
    ...(confinement !== undefined && { confinement }),
    ...(config.signals !== undefined && { signals: bindingRules(id, config.signals, operations) }),
  };
}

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
      kind: kind[resolvedLaunchIo(config)],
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

function serviceProvider(id: string, config: SharedOptions<Operations>): Endpoint | undefined {
  const { actions } = config;
  let provider = config.endpoint;
  if (provider || config.cmd === undefined) {
    provider = withServiceTimeouts(withServiceStdio(provider, actions), actions);
  }
  if (config.signals !== undefined && provider) {
    if (provider.signals !== undefined) {
      throw new Error("Specify observations on either the service or endpoint");
    }
    provider = { ...provider, signals: bindingRules(id, config.signals, actions) };
  }
  if (config.signals !== undefined && !provider && config.cmd === undefined) {
    throw new Error("Binding observations require a provider");
  }
  if (provider === undefined && config.cmd !== undefined) {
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
  const lease = config.lease ?? "request";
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
        lease,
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

function subprogram<const K extends SubprogramActionName = SubprogramActionName>(
  id: string,
  config?: SubprogramOptions<K>,
): Connected<Pick<SubprogramOperations, K>>;
function subprogram(
  id: string,
  config?: SubprogramOptions,
): Binding & { readonly ports: Record<string, Port> } {
  const activeOps = selectSubprogramOperations(config?.actions);
  const declaration = buildSubprogramDeclaration(id, config);
  return {
    id,
    ports: portsFor(id, SUBPROGRAM_OPERATIONS),
    actions: handles(id, activeOps),
    operations: activeOps,
    declaration,
  };
}

function agent<const A extends AgentOperations>(id: string, config: AgentOptions<A>): AgentBinding<A>;
function agent(id: string, config: AgentOptions): Binding & { readonly ports: Record<string, Port> } {
  const { actions, schemas } = config;
  const declaration = buildAgentDeclaration(id, config);
  return {
    id,
    ports: portsFor(id, actions),
    actions: handles(id, actions),
    operations: actions,
    declaration,
    ...(schemas !== undefined && { schemas }),
  };
}

const cap: {
  program: typeof executable;
  agent: typeof agent;
  subprogram: typeof subprogram;
  endpoint: typeof endpoint;
  service: typeof service;
  stream: typeof stream;
} = { program: executable, agent, subprogram, endpoint, service, stream };

export type {
  AgentOperation,
  AgentOperations,
  AgentOptions,
  AgentProvider,
} from "./agent-binding.policy.ts";
export type { AgentSandbox, SandboxConfig } from "./agent-prompts.policy.ts";
export type {
  Action,
  AgentBinding,
  Binding,
  CleanupCallOptions,
  EventRef,
  Operations,
  Port,
} from "./shape-payload.types.ts";
export { cap, eventName, port };
