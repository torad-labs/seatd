import type { Expr, Fields } from "./expr.policy.ts";

// Inert declaration ABI. The runtime can validate a binding and replay the
// enclosing program without loading the optional projection implementation.
interface BindingRule {
  readonly on: string;
  readonly issuer: string;
  readonly suite: string;
  readonly label: string;
  readonly translate: Readonly<Record<string, string>>;
  readonly values: Readonly<Record<string, number>>;
  readonly credit: {
    readonly via: "operation.decision";
    readonly role: string;
    readonly policy: "isolated@1" | "transfer@1" | "shared@1" | "weighted@1";
    readonly weights?: Readonly<Record<string, number>>;
  };
}

type TrailingJsonOption = boolean;

interface StdioMapping {
  readonly stdin?: "json" | "none" | { readonly field: string };
  readonly argv?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly envPassthrough?: readonly string[];
  readonly parseLastJsonLine?: TrailingJsonOption;
}

interface AgentPromptMapping {
  readonly brief?: string;
  readonly briefField?: string;
  readonly expectedSchema?: Fields;
}

type BindingMode = "observe" | "shared-service" | "partitioned" | "exclusive" | "admin";

type CapabilityKind =
  | "pipe-tool"
  | "pipe-agent"
  | "terminal"
  | "service"
  | "daemon-stream"
  | "transform-wasm";

type SandboxNetwork = "inherit" | "none";

interface SandboxConfig {
  readonly profile?: string;
  readonly deniedPaths?: readonly string[];
  readonly readOnlyRoots?: readonly string[];
  readonly readOnlyPaths?: readonly string[];
  readonly network?: SandboxNetwork;
}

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
      readonly readOnlyPaths?: readonly string[];
      readonly network?: SandboxNetwork;
    };

interface RealmPolicy {
  readonly grants: readonly {
    readonly target: string;
    readonly mode: BindingMode;
    readonly partition?: string;
    readonly relation?: "granted";
  }[];
}
interface EndpointTemplate {
  readonly realmPolicy?: RealmPolicy;
  readonly io?: "stdio" | "jsonl" | "pty" | "agent";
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
  readonly outcomes?: Readonly<
    Record<
      string,
      {
        readonly success: string;
        readonly failure?: string;
        readonly exitCodes?: Readonly<Record<string, string>>;
        readonly outcomeField?: string;
      }
    >
  >;
  readonly timeouts?: Readonly<Record<string, number>>;
  readonly prompts?: Readonly<Record<string, AgentPromptMapping>>;
  readonly signals?: readonly BindingRule[];
  readonly stdio?: Readonly<Record<string, StdioMapping>>;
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
  readonly serviceId?: string;
  readonly namespace?: string;
  readonly snapshot?: string;
  readonly lease?: "request" | "run";
  readonly id: string;
  readonly kind: "service";
  readonly mode: BindingMode;
  readonly revision: string;
  readonly capacity: number;
  readonly queue: number;
  readonly actions: readonly string[];
  readonly endpoint?: Endpoint;
  readonly dependsOn?: readonly string[];
}

interface StreamCapability {
  readonly id: string;
  readonly kind: "daemon-stream";
  readonly mode: "observe";
  readonly source: string;
  readonly events: readonly string[];
  readonly scope?: string;
  readonly keyField?: string;
  readonly intervalMs?: number;
  readonly cmd?: readonly string[];
  readonly cwd?: string;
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
  readonly children?: readonly string[];
  readonly ruleIds?: readonly string[];
  readonly name: string;
  readonly caps: readonly string[];
  readonly wires: readonly ClusterWire[];
  readonly budget: ClusterBudget;
  readonly drainOrder: readonly string[];
}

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
}

type ScopeSpec = KeyedScopeSpec;

type PolicyMode = "rule" | "control" | "shadow" | "human" | "model";
type LearningPermission = boolean;

type PolicyRunner =
  | { readonly kind: "capability"; readonly cap: string; readonly action?: string }
  | { readonly kind: "jsonl"; readonly cmd: readonly string[]; readonly cwd?: string }
  | {
      readonly kind: "http";
      readonly url: string;
      readonly model?: string;
      readonly headers?: Readonly<Record<string, string>>;
    };

interface PolicyOverride {
  readonly fromChoice: number;
  readonly mode: PolicyMode;
  readonly checkpoint: string;
  readonly learning?: LearningPermission;
  readonly runner?: PolicyRunner;
}

interface Policy {
  readonly learning?: LearningPermission;
  readonly overrides?: readonly PolicyOverride[];
  readonly runner?: PolicyRunner;
  readonly rule: string;
  readonly role: string;
  readonly checkpoint: string;
  readonly visible: readonly string[];
  readonly limit: number;
  readonly mode: PolicyMode;
}

export type {
  AgentPromptMapping,
  BindingMode,
  BindingRule,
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
  KeyedScopeSpec,
  MonitorRuntimeState,
  MonitorStateKind,
  MonitorStateSpec,
  MonitorTransition,
  Policy,
  PolicyMode,
  PolicyOverride,
  PolicyRunner,
  RealmPolicy,
  SandboxConfig,
  SandboxNetwork,
  ScopeSpec,
  ServiceCapability,
  SpecMonitor,
  StdioMapping,
  StreamCapability,
};
