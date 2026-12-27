import { cap as programCap, scope as programScope } from "@seatd/program/capabilities";

const cap: typeof programCap = programCap;
const scope: typeof programScope = programScope;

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
} from "@seatd/program/capabilities";
export { cap, scope };
