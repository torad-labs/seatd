import { cap as capabilities } from "./bindings.ts";
import type { KeyedScopeSpec } from "./capability-data.types.ts";

const cap: typeof capabilities = capabilities;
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
export { cap, scope };
