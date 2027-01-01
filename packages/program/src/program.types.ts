/** Authoring DSL for Seatd programs (`@seatd/program`). */
import {
  movePort as finiteMenu,
  attach as lowerAttach,
  awakeable as lowerAwakeable,
  choose as lowerChoose,
  delay as lowerDelay,
  emit as lowerEmit,
  stop as lowerStop,
} from "./authoring.ts";
import { cap as capabilities, port as makePort } from "./bindings.ts";
import { scope as scopes } from "./capabilities.types.ts";
import {
  DEFAULT_CHILD_PORT_RESERVE_MS as defaultChildPortReserveMs,
  childPort as makeChildPort,
  extensionBudget as makeExtensionBudget,
} from "./child-port.policy.ts";
import { cluster as makeCluster } from "./cluster.ts";
import {
  callerAction as makeCallerAction,
  on as makeOn,
  program as makeProgram,
  programAction as makeProgramAction,
  reduce as makeReduce,
  spec as makeSpec,
} from "./program-builders.ts";
import { exits as outcomes, MAX_REQUESTS as requestCeiling } from "./program-data.types.ts";
import {
  BATCH_ENVELOPE_TAG as batchEnvelopeTag,
  BATCH_ENVELOPE_VERSION as batchEnvelopeVersion,
  batchFrom as makeBatchFrom,
  instantiate as makeInstantiation,
  serializeProposal as makeSerializedProposal,
  tsProposal as makeTsProposal,
  PROPOSAL_ENVELOPE_TAG as proposalEnvelopeTag,
  PROPOSAL_ENVELOPE_VERSION as proposalEnvelopeVersion,
  stripCompilerLocations as stripSourceLocations,
} from "./proposal.ts";

const exits: typeof outcomes = outcomes;
const BATCH_ENVELOPE_TAG: typeof batchEnvelopeTag = batchEnvelopeTag;
const BATCH_ENVELOPE_VERSION: typeof batchEnvelopeVersion = batchEnvelopeVersion;
const batchFrom: typeof makeBatchFrom = makeBatchFrom;
const childPort: typeof makeChildPort = makeChildPort;
const DEFAULT_CHILD_PORT_RESERVE_MS: typeof defaultChildPortReserveMs = defaultChildPortReserveMs;
const extensionBudget: typeof makeExtensionBudget = makeExtensionBudget;
const instantiate: typeof makeInstantiation = makeInstantiation;
const PROPOSAL_ENVELOPE_TAG: typeof proposalEnvelopeTag = proposalEnvelopeTag;
const PROPOSAL_ENVELOPE_VERSION: typeof proposalEnvelopeVersion = proposalEnvelopeVersion;
const serializeProposal: typeof makeSerializedProposal = makeSerializedProposal;
const stripCompilerLocations: typeof stripSourceLocations = stripSourceLocations;
const tsProposal: typeof makeTsProposal = makeTsProposal;
const programAction: typeof makeProgramAction = makeProgramAction;
const callerAction: typeof makeCallerAction = makeCallerAction;
const on: typeof makeOn = makeOn;
const reduce: typeof makeReduce = makeReduce;
const program: typeof makeProgram = makeProgram;
const spec: typeof makeSpec = makeSpec;
const monitor: typeof makeSpec = makeSpec;

const cap: typeof capabilities = capabilities;
const port: typeof makePort = makePort;
const cluster: typeof makeCluster = makeCluster;
const scope: typeof scopes = scopes;
const attach: typeof lowerAttach = lowerAttach;
const awakeable: typeof lowerAwakeable = lowerAwakeable;
const choose: typeof lowerChoose = lowerChoose;
const delay: typeof lowerDelay = lowerDelay;
const emit: typeof lowerEmit = lowerEmit;
const movePort: typeof finiteMenu = finiteMenu;
const stop: typeof lowerStop = lowerStop;

export type {
  Action,
  AgentBinding,
  AgentOperation,
  AgentOperations,
  AgentOptions,
  AgentProvider,
  AgentSandbox,
  Binding,
  CleanupCallOptions,
  Operations,
  Port,
  SandboxConfig,
} from "./bindings.ts";
export type {
  ChildPortOptions,
  ExtensionBudgetEntry,
  ExtensionBudgetOptions,
} from "./child-port.policy.ts";
export type {
  ActionRetrySpec,
  AgentPromptMapping,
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
  DelayIntent,
  DelayOptions,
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
  PolicyOverride,
  PolicyRunner,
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
  SandboxNetwork,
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
export type {
  BatchCompletionOptions,
  BatchEnvelope,
  BatchFromOptions,
  BatchSlotInput,
  ProposalEnvelope,
  TsProposalOptions,
} from "./proposal.ts";
export const MAX_REQUESTS: number = requestCeiling;
export {
  attach,
  awakeable,
  BATCH_ENVELOPE_TAG,
  BATCH_ENVELOPE_VERSION,
  batchFrom,
  callerAction,
  cap,
  childPort,
  choose,
  cluster,
  DEFAULT_CHILD_PORT_RESERVE_MS,
  delay,
  emit,
  exits,
  extensionBudget,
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
