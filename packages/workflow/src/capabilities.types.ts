import type { Expr, Fields } from "./expr.policy.ts";

type BindingMode = "observe" | "shared-service" | "partitioned" | "exclusive" | "admin";

type CapabilityKind =
  | "pipe-tool"
  | "pipe-agent"
  | "terminal"
  | "service"
  | "daemon-stream"
  | "transform-wasm";

type ConfinementSpec =
  | {
      readonly provider: "wasm-v1";
      readonly hex: string;
      readonly digest: string;
    }
  | {
      readonly provider: "isolate";
      readonly profile: string;
      readonly hasBrokerFd?: boolean;
      readonly deniedPaths?: readonly string[];
    };

interface EndpointTemplate {
  readonly id: string;
  readonly cwd: string;
  readonly workspace: "shared" | "isolated";
  readonly argv: readonly string[];
  readonly adapter: string;
}

interface EndpointCatalog {
  readonly adapter: string;
  readonly revision: string;
}

interface Endpoint {
  readonly confinement?: ConfinementSpec;
  readonly template: EndpointTemplate;
  readonly catalog: EndpointCatalog;
  readonly actions: readonly string[];
  readonly cleanupMs: number;
}

interface EndpointCapability {
  readonly id: string;
  readonly kind: "pipe-tool" | "pipe-agent" | "terminal" | "transform-wasm";
  readonly mode: BindingMode;
  readonly endpoint: Endpoint;
  readonly dependsOn?: readonly string[];
}

interface ServiceCapability {
  readonly id: string;
  readonly kind: "service";
  readonly mode: BindingMode;
  readonly revision: string;
  readonly capacity: number;
  readonly queue: number;
  readonly actions: readonly string[];
  readonly dependsOn?: readonly string[];
}

interface StreamCapability {
  readonly id: string;
  readonly kind: "daemon-stream";
  readonly mode: "observe";
  readonly source: string;
  readonly events: readonly string[];
  readonly dependsOn?: readonly string[];
}

type Capability = EndpointCapability | ServiceCapability | StreamCapability;

interface ClusterWire {
  readonly from: string;
  readonly to: string;
  readonly port: string;
}

interface ClusterBudget {
  readonly maxActions: number;
  readonly timeoutMs: number;
}

interface ClusterSpec {
  readonly name: string;
  readonly caps: readonly string[];
  readonly wires: readonly ClusterWire[];
  readonly budget: ClusterBudget;
  readonly drainOrder: readonly string[];
}

const cap: {
  endpoint(id: string, config: Omit<EndpointCapability, "id">): EndpointCapability;
  service(id: string, config: Omit<ServiceCapability, "id" | "kind">): ServiceCapability;
  stream(id: string, config: Omit<StreamCapability, "id" | "kind" | "mode">): StreamCapability;
} = {
  endpoint(id: string, config: Omit<EndpointCapability, "id">): EndpointCapability {
    return { id, ...config };
  },
  service(id: string, config: Omit<ServiceCapability, "id" | "kind">): ServiceCapability {
    return { id, kind: "service", ...config };
  },
  stream(id: string, config: Omit<StreamCapability, "id" | "kind" | "mode">): StreamCapability {
    return { id, kind: "daemon-stream", mode: "observe", ...config };
  },
};

type MonitorStateKind = "hot" | "cold";

interface MonitorTransition {
  readonly to: string;
  readonly guard?: Expr;
  readonly patch?: Readonly<Record<string, Expr>>;
}

interface MonitorStateSpec {
  readonly kind: MonitorStateKind;
  readonly on?: Readonly<Record<string, string | MonitorTransition | readonly MonitorTransition[]>>;
  readonly escape?: string;
}

interface SpecMonitor {
  readonly name: string;
  readonly observes: readonly string[];
  readonly state: Fields;
  readonly initial: string;
  readonly successStates?: readonly string[];
  readonly isSealed?: boolean;
  readonly states: Readonly<Record<string, MonitorStateSpec>>;
}

interface MonitorRuntimeState {
  readonly state: string;
  readonly kind: MonitorStateKind;
  readonly values: Fields;
}

interface KeyedScopeSpec {
  readonly kind: "keyed";
  readonly id: string;
  readonly keyField: string;
  readonly policy: "replace-by-key" | "reject-duplicate";
  readonly events: readonly string[];
  readonly cleanupMs?: number;
}

interface FanoutScopeSpec {
  readonly kind: "fanout";
  readonly id: string;
  readonly concurrency: number;
  readonly maxRetries?: number;
  readonly order: "manifest";
  readonly openEvent: string;
  readonly itemEvent: string;
  readonly closeEvent: string;
}

type ScopeSpec = KeyedScopeSpec | FanoutScopeSpec;

const scope: {
  keyed(id: string, config: Omit<KeyedScopeSpec, "kind" | "id">): KeyedScopeSpec;
  fanout(id: string, config: Omit<FanoutScopeSpec, "kind" | "id">): FanoutScopeSpec;
} = {
  keyed(id: string, config: Omit<KeyedScopeSpec, "kind" | "id">): KeyedScopeSpec {
    return { kind: "keyed", id, ...config };
  },
  fanout(id: string, config: Omit<FanoutScopeSpec, "kind" | "id">): FanoutScopeSpec {
    return { kind: "fanout", id, ...config };
  },
};

export type {
  BindingMode,
  Capability,
  CapabilityKind,
  ClusterBudget,
  ClusterSpec,
  ClusterWire,
  ConfinementSpec,
  Endpoint,
  EndpointCapability,
  EndpointCatalog,
  EndpointTemplate,
  FanoutScopeSpec,
  KeyedScopeSpec,
  MonitorRuntimeState,
  MonitorStateKind,
  MonitorStateSpec,
  MonitorTransition,
  ScopeSpec,
  ServiceCapability,
  SpecMonitor,
  StreamCapability,
};
export { cap, scope };
