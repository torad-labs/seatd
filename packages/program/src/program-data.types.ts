/**
 * Core data structures for compiled Seatd programs (`ProgramPlan`).
 *
 * A `Source` holds the declarations produced by `@seatd/program` at build time.
 * A `ProgramObjective` (`CheckObjective`) states the independent authority, budget,
 * capability, monitor and receipt requirements a plan must satisfy before admission.
 */
import type {
  Capability,
  ClusterSpec,
  Endpoint,
  RealmPolicy,
  ScopeSpec,
  SpecMonitor,
} from "./capability-data.types.ts";
import type { Fields } from "./expr.policy.ts";
import type { SchemaRegistry, Shape } from "./field-schema.policy.ts";
import type { Controller, Reducer } from "./program-intents.types.ts";

interface ActionRetrySpec {
  readonly maxAttempts: number;
  readonly backoffMs: number;
  readonly multiplier?: number;
  readonly maxBackoffMs?: number;
  readonly retryOutcomes?: readonly string[];
}

interface Effect {
  readonly caller?: true;
  readonly input: Shape;
  readonly outcomes: Readonly<Record<string, Shape>>;
  readonly cap?: string;
  readonly retry?: ActionRetrySpec;
}

interface Completion {
  /** All successful paths require these exact application receipts, not similarly named emissions. */
  readonly requiredReceipts?: readonly { readonly action: string; readonly outcome: string }[];
  /** Frozen, ordered logical worklist, independent of scheduling and physical attempt IDs. */
  readonly members?: readonly { readonly id: string; readonly subject: string }[];
}
interface Contract extends Completion {
  readonly scope: string;
  readonly limit: number;
  readonly effects: Readonly<Record<string, Effect>>;
  readonly emits?: Readonly<Record<string, Shape>>;
  readonly awakeables?: Readonly<Record<string, Shape>>;
  readonly schemas?: SchemaRegistry;
  readonly proof: string;
  /** Other independently authorized terminal events; absent means proof is the only one. */
  readonly proofAlternatives?: readonly string[];
}

interface Duty {
  readonly id: string;
  readonly action: string;
  readonly after: readonly string[];
}

interface EvidencePort {
  readonly event?: string;
  readonly id: string;
  readonly producer: string;
  readonly generation: number;
  readonly after: readonly string[];
  readonly anyOf?: readonly string[];
}

interface Criterion {
  readonly fields: readonly string[];
  readonly limit: number;
}

interface ExtensionPort {
  readonly isOpenTopology?: true;
  readonly realmPolicy?: RealmPolicy;
  readonly deniedPaths?: readonly string[];
  readonly id: string;
  readonly child: CheckObjective;
  readonly actions: readonly string[];
  readonly successor?: string;
  readonly reserveMs: number;
}

interface Extension {
  readonly maxProposals: number;
  readonly maxActions: number;
  readonly maxChildren: number;
  readonly maxDepth: number;
  readonly ports: readonly ExtensionPort[];
}

type PolicyMode = "rule" | "control" | "shadow" | "human" | "model";

type LearningPermission = boolean;
interface Policy {
  readonly learning?: LearningPermission;
  readonly overrides?: readonly {
    readonly fromChoice: number;
    readonly mode: PolicyMode;
    readonly checkpoint: string;
    readonly learning?: LearningPermission;
  }[];
  readonly rule: string;
  readonly role: string;
  readonly checkpoint: string;
  readonly visible: readonly string[];
  readonly limit: number;
  readonly mode: PolicyMode;
}

interface Route {
  readonly action: string;
  readonly redirect?: string;
  readonly intercept?: string;
  readonly forbid?: true;
  readonly refusal?: string;
}

type Reservation = boolean;
interface Execution {
  readonly mode?: "autonomous" | "attended" | "service";
  readonly resources?: readonly {
    readonly id: string;
    readonly capacity: number;
    readonly held?: Reservation;
  }[];
  readonly realmPolicy?: RealmPolicy;
}
/** The launchers' contract, supplied independently of the program being checked. */
interface ProgramObjective extends Execution {
  readonly policy?: Policy;
  readonly routes?: readonly Route[];
  readonly extension?: Extension;
  readonly endpoint?: Endpoint;
  readonly caps?: readonly Capability[];
  readonly clusters?: readonly ClusterSpec[];
  readonly specs?: readonly SpecMonitor[];
  readonly scopes?: readonly ScopeSpec[];
  readonly contract?: Contract;
  readonly criterion?: Criterion;
  readonly requires?: readonly EvidencePort[];
  readonly duties?: readonly Duty[];
  readonly action: string;
  readonly timeoutMs: number;
}
type CheckObjective = ProgramObjective;
type ReactionRule = Controller;
type ProgramMonitor = SpecMonitor;

interface Source extends Execution, Completion {
  readonly routes?: readonly Route[];
  readonly effects?: Readonly<Record<string, Effect>>;
  readonly emits?: Readonly<Record<string, Shape>>;
  readonly awakeables?: Readonly<Record<string, Shape>>;
  readonly timeoutMs?: number;
  readonly limit?: number;
  readonly policy?: Policy;
  readonly extension?: Extension;
  readonly requires?: readonly EvidencePort[];
  readonly endpoint?: Endpoint;
  readonly caps?: readonly Capability[];
  readonly clusters?: readonly ClusterSpec[];
  readonly specs?: readonly SpecMonitor[];
  readonly scopes?: readonly ScopeSpec[];
  readonly schemas?: SchemaRegistry;
  readonly name: string;
  readonly initial: Fields;
  readonly rules: readonly Controller[];
  readonly reducers: readonly Reducer[];
}

const exits = {
  "check.passed": "success",
  "check.failed": "failure",
  "check.unknown": "uncertain",
  "check.expired": "expired",
} as const;
type Outcome = keyof typeof exits;
type EventName = "program.started" | Outcome;

interface Subscription {
  readonly id: string;
  readonly when: EventName;
  readonly intent: string;
}

interface ProgramData {
  readonly name: string;
  readonly subscriptions: Readonly<Record<string, string>>;
  readonly initial?: Fields;
  readonly reducers?: Readonly<Record<string, Reducer>>;
  readonly bank: Readonly<Record<string, Subscription | Controller>>;
  readonly objective: CheckObjective;
}

/** Serializable program data shared by composition, admission and replay. */
interface ProgramPlan extends ProgramData {
  readonly version: 2;
  readonly endpoint?: Endpoint;
  readonly caps?: readonly Capability[];
  readonly clusters?: readonly ClusterSpec[];
  readonly schemas?: SchemaRegistry;
  readonly specs?: readonly SpecMonitor[];
  readonly scopes?: readonly ScopeSpec[];
}

// Execution length is independent of declaration width and the default action allowance.
const MAX_REQUESTS = 256;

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
export type { Expr, Fields, Scalar, StateValue } from "./expr.policy.ts";
export type { FieldSchema, SchemaNode, SchemaRegistry, Shape } from "./field-schema.policy.ts";
export type { Handles } from "./program-builders.ts";
export type {
  AttachIntent,
  AwakeableIntent,
  AwakeableOptions,
  BinaryChoice,
  Choice,
  CleanupIntent,
  Controller,
  ControllerIntent,
  EmitIntent,
  EmitOptions,
  Exit,
  GuardedBranch,
  MatchIntent,
  MenuChoice,
  MenuChoiceOptions,
  Reducer,
  RequestIntent,
  RequestOptions,
  StopIntent,
} from "./program-intents.types.ts";
export type {
  ActionRetrySpec,
  CheckObjective,
  Contract,
  Criterion,
  Duty,
  Effect,
  EventName,
  EvidencePort,
  Extension,
  ExtensionPort,
  Outcome,
  Policy,
  PolicyMode,
  ProgramData,
  ProgramMonitor,
  ProgramObjective,
  ProgramPlan,
  ReactionRule,
  Route,
  Source,
  Subscription,
};

export { exits, MAX_REQUESTS };
