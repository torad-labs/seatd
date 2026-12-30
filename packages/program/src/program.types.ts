/**
 * Authoring DSL for Seatd programs (`@seatd/program`).
 *
 * Authors declare typed ports (`port`), capabilities (`cap`, `cluster`, `scope`),
 * state updates (`reduce`), reaction rules (`on`) and runtime safety/liveness
 * monitors (`monitor` / `spec`). `buildProgram` lowers all inline arrows into
 * pure data (`ProgramPlan`) at build time; the daemon never evaluates user code.
 */
import {
  type AuthoredRule,
  assemble,
  type Context,
  controller,
  type Definition,
  movePort as finiteMenu,
  attach as lowerAttach,
  awakeable as lowerAwakeable,
  choose as lowerChoose,
  emit as lowerEmit,
  stop as lowerStop,
  type MonitorDefinition,
  monitorState,
  type Signature,
} from "./authoring.ts";
import {
  type Action,
  cap as capabilities,
  eventName,
  type Input,
  port as makePort,
  type Port,
} from "./bindings.ts";
import { scope as scopes } from "./capabilities.types.ts";
import { cluster as makeCluster } from "./cluster.ts";
import { buildController, type Handles } from "./program-builders.ts";
import {
  type Contract,
  type Controller,
  type ControllerIntent,
  type Expr,
  type Fields,
  exits as outcomes,
  type Reducer,
  type RequestIntent,
  MAX_REQUESTS as requestCeiling,
  type Shape,
  type Source,
  type SpecMonitor,
} from "./program-data.types.ts";

import {
  instantiate as makeInstantiation,
  serializeProposal as makeSerializedProposal,
  tsProposal as makeTsProposal,
  PROPOSAL_ENVELOPE_TAG as proposalEnvelopeTag,
  PROPOSAL_ENVELOPE_VERSION as proposalEnvelopeVersion,
  stripCompilerLocations as stripSourceLocations,
} from "./proposal.ts";

// Only the authoring bundle sets this marker. An indirect call must not run
// an unchecked constructor callback that the static lowering pass never saw.
declare const programCheckedHandlerTag: string | undefined;
const exits: typeof outcomes = outcomes;
const instantiate: typeof makeInstantiation = makeInstantiation;
const PROPOSAL_ENVELOPE_TAG: typeof proposalEnvelopeTag = proposalEnvelopeTag;
const PROPOSAL_ENVELOPE_VERSION: typeof proposalEnvelopeVersion = proposalEnvelopeVersion;
const serializeProposal: typeof makeSerializedProposal = makeSerializedProposal;
const stripCompilerLocations: typeof stripSourceLocations = stripSourceLocations;
const tsProposal: typeof makeTsProposal = makeTsProposal;
interface ProgramAction<S extends Shape> extends Action<Input<S>, undefined> {
  from(reads: Readonly<Record<keyof S, string>>): RequestIntent;
}

function actionHandle<const S extends Shape, T extends { readonly isCallerAction?: true }>(
  key: string,
  input: S,
  ownership: T,
): ProgramAction<S> & T {
  const failDirect = (): never => {
    throw new Error("Compile action calls with buildProgram or use .from() for state reads");
  };
  const from = (reads: Readonly<Record<keyof S, string>>): RequestIntent =>
    Object.freeze({
      kind: "request" as const,
      action: key,
      ...(ownership.isCallerAction && { caller: true as const }),
      reads: Object.freeze({ ...reads }),
    });
  return Object.freeze(Object.assign(failDirect, ownership, { key, input, owner: undefined, from }));
}

/** The launch objective supplies the binding. Aliases must never replace the captured factory. */
function programAction<const S extends Shape>(key: string, input: S): ProgramAction<S> {
  return actionHandle(key, input, {});
}

/** A caller action cannot be rebound to a managed endpoint, even by a matching bare name. */
function callerAction<const S extends Shape>(
  key: string,
  input: S,
): ProgramAction<S> & { readonly isCallerAction: true } {
  return actionHandle(key, input, { isCallerAction: true });
}

const cap: typeof capabilities = capabilities;
const port: typeof makePort = makePort;
const cluster: typeof makeCluster = makeCluster;
const scope: typeof scopes = scopes;
const attach: typeof lowerAttach = lowerAttach;
const awakeable: typeof lowerAwakeable = lowerAwakeable;
const choose: typeof lowerChoose = lowerChoose;
const emit: typeof lowerEmit = lowerEmit;
const movePort: typeof finiteMenu = finiteMenu;
const stop: typeof lowerStop = lowerStop;
function on(
  signature: Omit<Controller, "intent">,
  handler: (constructors: Handles) => ControllerIntent,
): Controller;
function on<T = Fields, S extends Fields = Fields>(
  signature: Signature<T>,
  handler: (event: T, ctx: Context<S>) => ControllerIntent,
): AuthoredRule;
function on(
  ...args: [
    Signature<unknown> | Omit<Controller, "intent">,
    ((event: never, ctx: Context) => ControllerIntent) | ControllerIntent,
  ]
): Controller {
  if (isConstructorRule(args)) {
    if (typeof programCheckedHandlerTag === "string" && !Object.hasOwn(args[1], programCheckedHandlerTag)) {
      throw new Error("Unchecked program handler: use a statically resolved on() declaration");
    }
    return buildController(args[0], args[1]);
  }
  const [signature, handler] = args;
  if (typeof handler === "function" || !isAuthored(signature)) {
    throw new Error("Compile typed handlers with buildProgram");
  }
  return controller(signature, handler);
}
function isAuthored(
  signature: Signature<unknown> | Omit<Controller, "intent">,
): signature is Signature<unknown> {
  return signature.requests?.every((request) => typeof request !== "string") ?? true;
}
function isConstructorRule(
  args: readonly [Signature<unknown> | Omit<Controller, "intent">, unknown],
): args is [Omit<Controller, "intent">, (constructors: Handles) => ControllerIntent] {
  const [signature, handler] = args;
  return (
    typeof handler === "function" && typeof signature.when === "string" && typeof signature.id === "string"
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
  if (typeof patch === "function") {
    throw new Error("Compile typed reducers with buildProgram");
  }
  if (typeof signature === "string" || "name" in signature) {
    const when = eventName(signature);
    return { id: `reduce.${when}`, when, patch: {}, ...options };
  }
  return { ...signature, patch, ...options };
}
function program(source: Definition): Source {
  return assemble(source);
}
function spec(contract: Contract): Contract;
function spec(name: string, definition: MonitorDefinition): SpecMonitor;
function spec(contractOrName: Contract | string, definition?: MonitorDefinition): Contract | SpecMonitor {
  if (typeof contractOrName !== "string") {
    return contractOrName;
  }
  if (!definition) {
    throw new Error("Expected monitor definition");
  }
  return {
    name: contractOrName,
    ...definition,
    observes: definition.observes.map(eventName),
    states: Object.fromEntries(
      Object.entries(definition.states).map(([key, state]) => [key, monitorState(state)]),
    ),
  };
}
const monitor: typeof spec = spec;

export type { Action, Binding, Operations, Port } from "./bindings.ts";
export type {
  ActionRetrySpec,
  AttachIntent,
  AwakeableIntent,
  AwakeableOptions,
  BinaryChoice,
  BindingMode,
  Capability,
  CapabilityKind,
  CheckObjective,
  Choice,
  CleanupIntent,
  ClusterBudget,
  ClusterSpec,
  ClusterWire,
  ConfinementSpec,
  Contract,
  Controller,
  ControllerIntent,
  Criterion,
  Duty,
  Effect,
  EmitIntent,
  EmitOptions,
  Endpoint,
  EndpointCapability,
  EndpointCatalog,
  EndpointTemplate,
  EventName,
  EvidencePort,
  Exit,
  Expr,
  Extension,
  ExtensionPort,
  FieldSchema,
  Fields,
  GuardedBranch,
  Handles,
  KeyedScopeSpec,
  MatchIntent,
  MenuChoice,
  MenuChoiceOptions,
  MonitorRuntimeState,
  MonitorStateKind,
  MonitorStateSpec,
  MonitorTransition,
  Outcome,
  Policy,
  PolicyMode,
  ProgramData,
  ProgramMonitor,
  ProgramObjective,
  ProgramPlan,
  ReactionRule,
  RealmPolicy,
  Reducer,
  RequestIntent,
  RequestOptions,
  Route,
  Scalar,
  SchemaNode,
  SchemaRegistry,
  ScopeSpec,
  ServiceCapability,
  Shape,
  Source,
  SpecMonitor,
  StateValue,
  StopIntent,
  StreamCapability,
  Subscription,
} from "./program-data.types.ts";
export type { ProposalEnvelope, TsProposalOptions } from "./proposal.ts";
export const MAX_REQUESTS: number = requestCeiling;
export {
  attach,
  awakeable,
  callerAction,
  cap,
  choose,
  cluster,
  emit,
  exits,
  instantiate,
  monitor,
  movePort,
  on,
  PROPOSAL_ENVELOPE_TAG,
  PROPOSAL_ENVELOPE_VERSION,
  port,
  program,
  programAction,
  reduce,
  scope,
  serializeProposal,
  spec,
  stop,
  stripCompilerLocations,
  tsProposal,
};
