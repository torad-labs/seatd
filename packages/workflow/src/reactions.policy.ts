import {
  checkWorkspaceWaits as programCheckWorkspaceWaits,
  compileProgram as programCompileProgram,
  compileReactions as programCompileReactions,
  confinedEndpoint as programConfinedEndpoint,
  deriveObjective as programDeriveObjective,
  linkCost as programLinkCost,
  simulateBatch as programSimulateBatch,
  verifyBatch as programVerifyBatch,
  verifyLink as programVerifyLink,
  verifyReactions as programVerifyReactions,
} from "@seatd/program/reactions";

const checkWorkspaceWaits: typeof programCheckWorkspaceWaits = programCheckWorkspaceWaits;
const compileProgram: typeof programCompileProgram = programCompileProgram;
const deriveObjective: typeof programDeriveObjective = programDeriveObjective;
const compileReactions: typeof programCompileReactions = programCompileReactions;
const confinedEndpoint: typeof programConfinedEndpoint = programConfinedEndpoint;
const linkCost: typeof programLinkCost = programLinkCost;
const simulateBatch: typeof programSimulateBatch = programSimulateBatch;
const verifyBatch: typeof programVerifyBatch = programVerifyBatch;
const verifyLink: typeof programVerifyLink = programVerifyLink;
const verifyReactions: typeof programVerifyReactions = programVerifyReactions;

export type {
  Batch,
  BindingMode,
  Capability,
  CheckObjective,
  Choice,
  CleanupIntent,
  ClusterSpec,
  Controller,
  ControllerIntent,
  Duty,
  Endpoint,
  EndpointCatalog,
  EndpointTemplate,
  EventName,
  EvidencePort,
  Exit,
  Extension,
  ExtensionPort,
  Fields,
  MonitorRuntimeState,
  Outcome,
  Policy,
  PolicyMode,
  ProgramPlan,
  ReactionPlan,
  ScopeSpec,
  Source,
  SpecMonitor,
  Subscription,
  Ticket,
} from "@seatd/program/reactions";
export {
  checkWorkspaceWaits,
  compileProgram,
  compileReactions,
  confinedEndpoint,
  deriveObjective,
  linkCost,
  simulateBatch,
  verifyBatch,
  verifyLink,
  verifyReactions,
};
