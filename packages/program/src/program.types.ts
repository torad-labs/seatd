import {
  assemble,
  controller,
  type Context,
  type AuthoredRule,
  type Signature,
  type Definition,
  type MonitorDefinition,
} from "./authoring.ts";
import { eventName, type Port } from "./bindings.ts";
import type { RealmPolicy } from "./capabilities.types.ts";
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
  readonly realmPolicy?: RealmPolicy;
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
interface Execution {
  readonly mode?: "autonomous" | "attended" | "service";
  readonly resources?: readonly { readonly id: string; readonly capacity: number; readonly held?: boolean }[];
  readonly realmPolicy?: RealmPolicy;
}
interface CheckObjective extends Execution {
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

interface Source extends Execution {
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

function on(
  signature: Omit<Controller, "intent">,
  handler: (constructors: Handles) => ControllerIntent,
): Controller;
function on<T = Fields>(
  signature: Signature<T>,
  handler: (data: T, ctx: Context) => ControllerIntent,
): AuthoredRule;
function on(
  signature: Omit<Controller, "intent"> | Signature<unknown>,
  handler:
    | ((constructors: Handles) => ControllerIntent)
    | ((data: never, ctx: Context) => ControllerIntent)
    | ControllerIntent,
): Controller {
  if (typeof handler !== "function") return controller(signature as Signature<unknown>, handler);
  if (!signature.id) throw new Error("Compile typed handlers with buildProgram");
  return buildController(
    signature as Omit<Controller, "intent">,
    handler as (constructors: Handles) => ControllerIntent,
  );
}
function reduce<T = Fields, S = Readonly<Record<string, number>>>(
  when: string | Port<T>,
  handler: (state: S, event: T) => Fields,
): Reducer;
function reduce(
  signature: Pick<Reducer, "id" | "when">,
  patch: Reducer["patch"],
  options?: { readonly compute?: Readonly<Record<string, Expr>> },
): Reducer;
function reduce(
  signature: Pick<Reducer, "id" | "when"> | string | Port,
  patch: Reducer["patch"] | ((state: never, event: never) => Fields),
  options?: { readonly compute?: Readonly<Record<string, Expr>> },
): Reducer {
  if (typeof patch === "function") throw new Error("Compile typed reducers with buildProgram");
  if (typeof signature === "string" || "name" in signature) {
    const when = eventName(signature);
    return { id: "reduce." + when, when, patch: {}, ...options };
  }
  return { ...signature, patch, ...options };
}
function program(source: Definition): Source {
  return assemble(source);
}
function spec(contract: Contract): Contract;
function spec(name: string, definition: MonitorDefinition): SpecMonitor;
function spec(contractOrName: Contract | string, definition?: MonitorDefinition): Contract | SpecMonitor {
  if (typeof contractOrName !== "string") return contractOrName;
  if (!definition) throw new Error("Expected monitor definition");
  return {
    name: contractOrName,
    ...definition,
    observes: definition.observes.map(eventName),
    states: definition.states as SpecMonitor["states"],
  };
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

export { cap, port, type Port, type Action, type Binding, type Operations } from "./bindings.ts";
export { scope, type RealmPolicy } from "./capabilities.types.ts";
export { attach, awakeable, choose, emit, stop } from "./authoring.ts";
export { cluster } from "./cluster.ts";
