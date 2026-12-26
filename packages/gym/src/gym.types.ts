import type {
  Capability,
  CheckObjective,
  ClusterSpec,
  ClusterWire,
  Controller,
  Effect,
  Endpoint,
  FanoutScopeSpec,
  Policy,
  Route,
  ScopeSpec,
  Source,
  SpecMonitor,
  StreamCapability,
} from "@seatd/workflow/program";

interface Trial {
  readonly id: string;
  readonly caseId: string;
  readonly attempt: string;
  readonly seed: string;
  readonly worldVersion: string;
  readonly evidenceVersion: string;
}

interface Recipe {
  readonly name: string;
  readonly trials: readonly Trial[];
  readonly capacity: number;
  readonly maxSteps: number;
  readonly timeoutMs: number;
  readonly endpoint: Endpoint;
}

interface Slot {
  readonly id: string;
  readonly subject: string;
}

interface BatchManifest {
  readonly version: 1;
  readonly slots: readonly Slot[];
  readonly capacity: number;
  readonly maxActions: number;
}

interface Project {
  readonly source: Source;
  readonly objective: CheckObjective;
  readonly batch: BatchManifest;
}

interface Receipt extends Slot {
  readonly evidence: string;
  readonly observationVersion: string;
  readonly end: "terminated" | "truncated";
  readonly cleaned: true;
  readonly reward: number;
}

type CaptureClass = "decisions" | "applied-actions" | "native-evidence" | "receipts";

interface CaptureSpec {
  readonly classes: readonly CaptureClass[];
  readonly retention: number;
}

interface LabelMapping {
  readonly when: string | boolean | number;
  readonly label: string;
  readonly value?: number;
}

interface LabelDecision {
  readonly kind: string;
  readonly role: string;
  readonly checkpoint: string;
}

interface LabelRule {
  readonly id: string;
  readonly action: string;
  readonly source: "receipt" | "annotation";
  readonly kind?: string;
  readonly field: string;
  readonly values: readonly LabelMapping[];
  readonly units: string;
  readonly decision?: LabelDecision;
  readonly isRequired?: true;
}

interface ViewSpec {
  readonly name: string;
  readonly purpose: "training" | "evaluation" | "diagnostics";
  readonly subscriber: string;
  readonly fields: readonly string[];
  readonly retention: number;
  readonly rules: readonly LabelRule[];
  readonly capture: CaptureSpec;
  readonly isRequired?: true;
}

interface ParticipantRole {
  readonly id: string;
  readonly kind: "pipe-agent" | "policy";
  readonly endpoint?: Endpoint;
  readonly policy?: Policy;
  readonly reads?: readonly string[];
}

interface WorldRole {
  readonly id: string;
  readonly kind: "pipe-tool" | "terminal";
  readonly mode: "exclusive";
  readonly endpoint: Endpoint;
  readonly resetAction?: string;
  readonly cleanupAction?: string;
}

interface BuilderRole {
  readonly id: string;
  readonly kind: "pipe-tool";
  readonly mode: "exclusive" | "partitioned";
  readonly endpoint: Endpoint;
  readonly dependsOn?: readonly string[];
}

interface ServiceRole {
  readonly id: string;
  readonly revision: string;
  readonly capacity: number;
  readonly queue: number;
  readonly actions: readonly string[];
  readonly dependsOn?: readonly string[];
}

interface ExaminerRole {
  readonly id: string;
  readonly sealedFields: readonly string[];
  readonly sealedActions: readonly string[];
  readonly monitor: SpecMonitor;
  readonly endpoint?: Endpoint;
  readonly routes?: readonly Route[];
}

interface EnvironmentConfig {
  readonly participant: ParticipantRole;
  readonly world: WorldRole;
  readonly builder?: BuilderRole;
  readonly services: readonly ServiceRole[];
  readonly examiner: ExaminerRole;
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
}

interface PrepareConfig {
  readonly source: string;
  readonly split: string;
  readonly seed: string;
  readonly timeoutMs: number;
  readonly endpoint: Endpoint;
}

interface PreparePlan {
  readonly source: Source;
  readonly objective: CheckObjective;
}

interface TrialsConfig {
  readonly trials: readonly Trial[];
  readonly concurrency: number;
  readonly maxSteps: number;
  readonly timeoutMs: number;
  readonly openEvent?: string;
  readonly itemEvent?: string;
  readonly closeEvent?: string;
}

interface TrialsPlan {
  readonly name: string;
  readonly scope: FanoutScopeSpec;
  readonly batch: BatchManifest;
  readonly maxSteps: number;
  readonly timeoutMs: number;
}

interface LessonConfig {
  readonly mode: "native" | "interactive" | "collect" | "evaluate";
  readonly environment: EnvironmentDescriptor;
  readonly trials: TrialsPlan;
  readonly capture?: CaptureSpec;
  readonly labels?: readonly LabelRule[];
  readonly views?: readonly ViewSpec[];
  readonly participantRules?: readonly Controller[];
}

interface LessonPlan extends Project {
  readonly mode: LessonConfig["mode"];
  readonly environment: EnvironmentDescriptor;
  readonly capture?: CaptureSpec;
  readonly labels: readonly LabelRule[];
  readonly views: readonly ViewSpec[];
}

interface TransferExerciseConfig {
  readonly environment: EnvironmentDescriptor;
  readonly trials: TrialsPlan;
  readonly minBrowseClean: number;
  readonly minTransferGain: number;
  readonly maxRounds: number;
  readonly capture?: CaptureSpec;
  readonly labels?: readonly LabelRule[];
  readonly views?: readonly ViewSpec[];
}

interface ExercisePlan extends Project {
  readonly environment: EnvironmentDescriptor;
  readonly monitor: SpecMonitor;
  readonly scopes: readonly ScopeSpec[];
  readonly views: readonly ViewSpec[];
}

interface WrapExerciseConfig {
  readonly participant: Source;
  readonly world: WorldRole;
  readonly examiner: ExaminerRole;
  readonly proofEvent: string;
  readonly action: string;
  readonly timeoutMs: number;
  readonly effects: Readonly<Record<string, Effect>>;
}

export type {
  BatchManifest,
  BuilderRole,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerRole,
  ExercisePlan,
  LabelDecision,
  LabelMapping,
  LabelRule,
  LessonConfig,
  LessonPlan,
  ParticipantRole,
  PrepareConfig,
  PreparePlan,
  Project,
  Receipt,
  Recipe,
  ServiceRole,
  Slot,
  TransferExerciseConfig,
  Trial,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
  WorldRole,
  WrapExerciseConfig,
};
