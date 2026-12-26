import type { Capability, ClusterSpec, Endpoint, ScopeSpec, SpecMonitor } from "./capabilities.types.ts";
import type { Expr, Fields } from "./expr.policy.ts";
import { buildController, type Handles } from "./program-builders.ts";
import type { Controller, ControllerIntent, Reducer } from "./program-intents.types.ts";
import type { SchemaRegistry, Shape } from "./schema-v2.policy.ts";

interface Effect {
  readonly input: Shape;
  readonly outcomes: Readonly<Record<string, Shape>>;
  readonly cap?: string;
}

interface Contract {
  readonly scope: string;
  readonly limit: number;
  readonly effects: Readonly<Record<string, Effect>>;
  readonly emits?: Readonly<Record<string, Shape>>;
  readonly awakeables?: Readonly<Record<string, Shape>>;
  readonly schemas?: SchemaRegistry;
  readonly proof: string;
}

interface Duty {
  readonly id: string;
  readonly action: string;
  readonly after: readonly string[];
}

interface EvidencePort {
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

interface Policy {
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
}

/** The launchers' contract, supplied independently of the program being checked. */
interface CheckObjective {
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

interface Source {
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

/** Run only while building. Handlers receive data constructors, never a dispatcher. */
function on(
  signature: Omit<Controller, "intent">,
  handler: (constructors: Handles) => ControllerIntent,
): Controller {
  return buildController(signature, handler);
}

function reduce(
  signature: Pick<Reducer, "id" | "when">,
  patch: Reducer["patch"],
  options?: { readonly compute?: Readonly<Record<string, Expr>> },
): Reducer {
  return { ...signature, patch, ...(options?.compute !== undefined && { compute: options.compute }) };
}

function program(source: Source): Source {
  return source;
}

function spec(contract: Contract): Contract;
function spec(name: string, definition: Omit<SpecMonitor, "name">): SpecMonitor;
function spec(
  contractOrName: Contract | string,
  definition?: Omit<SpecMonitor, "name">,
): Contract | SpecMonitor {
  if (typeof contractOrName === "string") {
    if (!definition) {
      throw new Error("Expected monitor definition");
    }
    return { name: contractOrName, ...definition };
  }
  return contractOrName;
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

/** Single unified composable Program v2 schema (no v3-v6 version silos). */
interface ProgramPlan extends ProgramData {
  readonly version: 2;
  readonly endpoint?: Endpoint;
  readonly caps?: readonly Capability[];
  readonly clusters?: readonly ClusterSpec[];
  readonly schemas?: SchemaRegistry;
  readonly specs?: readonly SpecMonitor[];
  readonly scopes?: readonly ScopeSpec[];
}

type ReactionPlan = ProgramPlan;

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
} from "./capabilities.types.ts";
export type { Expr, Fields, Scalar, StateValue } from "./expr.policy.ts";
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
export type { FieldSchema, SchemaNode, SchemaRegistry, Shape } from "./schema-v2.policy.ts";
export type {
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
  ProgramPlan,
  ReactionPlan,
  Route,
  Source,
  Subscription,
};
export { exits, on, program, reduce, spec };
