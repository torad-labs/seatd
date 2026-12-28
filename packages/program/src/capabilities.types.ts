import { cap as capabilities } from "./bindings.ts";
import type { KeyedScopeSpec } from "./capability-data.types.ts";
import { SUBPROGRAM_ADAPTER as subprogramAdapter } from "./subprogram-binding.policy.ts";

const cap: typeof capabilities = capabilities;
const SUBPROGRAM_ADAPTER: typeof subprogramAdapter = subprogramAdapter;
const scope: {
  keyed(id: string, config: Omit<KeyedScopeSpec, "kind" | "id">): KeyedScopeSpec;
} = {
  keyed(id: string, config: Omit<KeyedScopeSpec, "kind" | "id">): KeyedScopeSpec {
    return { kind: "keyed", id, ...config };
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
  KeyedScopeSpec,
  MonitorRuntimeState,
  MonitorStateKind,
  MonitorStateSpec,
  MonitorTransition,
  RealmPolicy,
  ScopeSpec,
  ServiceCapability,
  SpecMonitor,
  StreamCapability,
} from "./capability-data.types.ts";
export type { SubprogramOperations, SubprogramOptions } from "./subprogram-binding.policy.ts";
export { cap, SUBPROGRAM_ADAPTER, scope };
