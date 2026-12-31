import {
  isDirectIsolateEndpoint as checkDirectIsolateEndpoint,
  isPipeSandboxedEndpoint as checkPipeSandboxedEndpoint,
  effectiveSandboxNetwork as resolveSandboxNetwork,
} from "./agent-prompts.policy.ts";
import { cap as capabilities } from "./bindings.ts";
import { actionsOf as capabilityActions } from "./capability-actions.policy.ts";
import type { KeyedScopeSpec } from "./capability-data.types.ts";
import {
  type SubprogramOperations,
  SUBPROGRAM_ADAPTER as subprogramAdapter,
  SUBPROGRAM_OPERATIONS as subprogramOperations,
} from "./subprogram-binding.policy.ts";

const actionsOf: typeof capabilityActions = capabilityActions;
const cap: typeof capabilities = capabilities;
const SUBPROGRAM_ADAPTER: typeof subprogramAdapter = subprogramAdapter;
const SUBPROGRAM_OPERATIONS: SubprogramOperations = subprogramOperations;
const effectiveSandboxNetwork: typeof resolveSandboxNetwork = resolveSandboxNetwork;
const isPipeSandboxedEndpoint: typeof checkPipeSandboxedEndpoint = checkPipeSandboxedEndpoint;
const isDirectIsolateEndpoint: typeof checkDirectIsolateEndpoint = checkDirectIsolateEndpoint;
const scope: {
  keyed(id: string, config: Omit<KeyedScopeSpec, "kind" | "id">): KeyedScopeSpec;
} = {
  keyed(id: string, config: Omit<KeyedScopeSpec, "kind" | "id">): KeyedScopeSpec {
    return { kind: "keyed", id, ...config };
  },
};

export type {
  AgentOperation,
  AgentOperations,
  AgentOptions,
  AgentProvider,
} from "./agent-binding.policy.ts";
export type { AgentSandbox } from "./agent-prompts.policy.ts";
export type {
  AgentPromptMapping,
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
  KeyedScopeSpec,
  MonitorRuntimeState,
  MonitorStateKind,
  MonitorStateSpec,
  MonitorTransition,
  RealmPolicy,
  SandboxConfig,
  SandboxNetwork,
  ScopeSpec,
  ServiceCapability,
  SpecMonitor,
  StreamCapability,
} from "./capability-data.types.ts";
export type { SubprogramOperations, SubprogramOptions } from "./subprogram-binding.policy.ts";
export {
  actionsOf,
  cap,
  effectiveSandboxNetwork,
  isDirectIsolateEndpoint,
  isPipeSandboxedEndpoint,
  SUBPROGRAM_ADAPTER,
  SUBPROGRAM_OPERATIONS,
  scope,
};
