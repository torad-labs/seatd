import type {
  Binding,
  Capability,
  ClusterSpec,
  ClusterWire,
  Endpoint,
  Fields,
  Operations,
  Policy,
  Route,
  SchemaRegistry,
  ServiceCapability,
  SpecMonitor,
  StreamCapability,
} from "@seatd/program/program";

type ParticipantMoveMap = Readonly<Record<string, Fields>>;
type ParticipantMoves = readonly string[] | ParticipantMoveMap;

interface ParticipantRole {
  readonly id: string;
  readonly kind: "pipe-agent" | "pipe-tool" | "policy";
  readonly mode?: "exclusive" | "partitioned";
  readonly endpoint?: Endpoint;
  readonly operations?: Operations;
  readonly schemas?: SchemaRegistry;
  readonly action?: string;
  readonly inputReads?: Readonly<Record<string, string>>;
  readonly policy?: Policy;
  readonly policies?: readonly Policy[];
  readonly moves?: ParticipantMoves;
  readonly moveField?: string;
  readonly defaultMove?: string;
  readonly reads?: readonly string[];
}

interface ParticipantBindingRole {
  readonly capability: Binding;
  readonly id?: string;
  readonly mode?: "exclusive" | "partitioned";
  readonly action?: string;
  readonly inputReads?: Readonly<Record<string, string>>;
  readonly policy?: Policy;
  readonly policies?: readonly Policy[];
  readonly moves?: ParticipantMoves;
  readonly moveField?: string;
  readonly defaultMove?: string;
  readonly reads?: readonly string[];
}

type ParticipantRoleInput = ParticipantRole | ParticipantBindingRole | Binding;

interface WorldRole {
  readonly id: string;
  readonly kind: "pipe-tool" | "terminal";
  readonly mode: "exclusive" | "partitioned";
  readonly endpoint: Endpoint;
  readonly operations?: Operations;
  readonly schemas?: SchemaRegistry;
  readonly resetAction?: string;
  readonly episodeAction?: string;
  readonly stepAction?: string;
  readonly cleanupAction?: string;
}

interface WorldBindingRole {
  readonly capability: Binding;
  readonly id?: string;
  readonly mode?: "exclusive" | "partitioned";
  readonly resetAction?: string;
  readonly episodeAction?: string;
  readonly stepAction?: string;
  readonly cleanupAction?: string;
}

type WorldRoleInput = WorldRole | WorldBindingRole | Binding;

interface BuilderRole {
  readonly id: string;
  readonly kind: "pipe-tool";
  readonly mode: "exclusive" | "partitioned";
  readonly endpoint: Endpoint;
  readonly operations?: Operations;
  readonly schemas?: SchemaRegistry;
  readonly dependsOn?: readonly string[];
}

interface BuilderBindingRole {
  readonly capability: Binding;
  readonly id?: string;
  readonly mode?: "exclusive" | "partitioned";
  readonly dependsOn?: readonly string[];
}

type BuilderRoleInput = BuilderRole | BuilderBindingRole | Binding;

interface ServiceRole {
  readonly id: string;
  readonly serviceId?: string;
  readonly namespace?: string;
  readonly snapshot?: string;
  readonly lease?: "request" | "run";
  readonly revision: string;
  readonly capacity: number;
  readonly queue: number;
  readonly actions: readonly string[];
  readonly endpoint?: Endpoint;
  readonly operations?: Operations;
  readonly schemas?: SchemaRegistry;
  readonly dependsOn?: readonly string[];
}

interface ServiceBindingRole {
  readonly capability: Binding;
  readonly dependsOn?: readonly string[];
}

type ServiceRoleInput = ServiceRole | ServiceBindingRole | ServiceCapability | Binding;

interface ExaminerRole {
  readonly id: string;
  readonly sealedFields: readonly string[];
  readonly sealedActions: readonly string[];
  readonly monitor: SpecMonitor;
  readonly hasSynthesizedMonitor?: boolean;
  readonly endpoint?: Endpoint;
  readonly operations?: Operations;
  readonly schemas?: SchemaRegistry;
  readonly routes?: readonly Route[];
}

interface ExaminerBindingRole {
  readonly capability: Binding;
  readonly id?: string;
  readonly sealedFields?: readonly string[];
  readonly sealedActions?: readonly string[];
  readonly monitor?: SpecMonitor;
  readonly passOutcome?: string;
  readonly failOutcomes?: readonly string[];
  readonly routes?: readonly Route[];
}

type ExaminerRoleInput = ExaminerRole | ExaminerBindingRole | Binding;

interface EnvironmentConfig {
  readonly participant: ParticipantRoleInput;
  readonly world: WorldRoleInput;
  readonly builder?: BuilderRoleInput;
  readonly services?: readonly ServiceRoleInput[];
  readonly examiner: ExaminerRoleInput;
  readonly streams?: readonly StreamCapability[];
  readonly wires?: readonly ClusterWire[];
  readonly budget: { readonly maxActions: number; readonly timeoutMs: number };
}

interface EnvironmentDescriptor {
  readonly name: string;
  readonly participant: ParticipantRole;
  readonly world: WorldRole;
  readonly builder?: BuilderRole;
  readonly services: readonly ServiceRole[];
  readonly examiner: ExaminerRole;
  readonly caps: readonly Capability[];
  readonly cluster: ClusterSpec;
  readonly routes: readonly Route[];
  readonly specs: readonly SpecMonitor[];
  readonly schemas?: SchemaRegistry;
}

export type {
  BuilderBindingRole,
  BuilderRole,
  BuilderRoleInput,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerBindingRole,
  ExaminerRole,
  ExaminerRoleInput,
  ParticipantBindingRole,
  ParticipantMoveMap,
  ParticipantMoves,
  ParticipantRole,
  ParticipantRoleInput,
  ServiceBindingRole,
  ServiceRole,
  ServiceRoleInput,
  WorldBindingRole,
  WorldRole,
  WorldRoleInput,
};
