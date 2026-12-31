import type {
  Capability,
  CheckObjective,
  ClusterSpec,
  ClusterWire,
  Controller,
  Endpoint,
  Fields,
  Policy,
  Reducer,
  Route,
  Shape,
  Source,
  SpecMonitor,
  StreamCapability,
} from "@seatd/program/program";
import type { Rule as SignalProfile } from "@seatd/signals";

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

type LabelRule = SignalProfile | FieldLabel;

interface FieldLabel {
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
  readonly policies?: readonly Policy[];
  readonly reads?: readonly string[];
}

interface WorldRole {
  readonly id: string;
  readonly kind: "pipe-tool" | "terminal";
  readonly mode: "exclusive" | "partitioned";
  readonly endpoint: Endpoint;
  readonly resetAction?: string;
  readonly episodeAction?: string;
  readonly stepAction?: string;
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
  readonly endpoint?: Endpoint;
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
  /** If present, generate and seal before independent native audit and publication. */
  readonly generator?: string;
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
  /** Number of independently seeded logical slots per manifest row. */
  readonly repeats?: number;
  readonly replacements?: number;
}

interface TrialsPlan {
  readonly replacements: number;
  readonly name: string;
  readonly batch: BatchManifest;
  readonly maxSteps: number;
  readonly timeoutMs: number;
}

interface LessonSchemaConfig {
  readonly input?: Shape;
  readonly observation?: Shape;
  readonly stepInput?: Shape;
  readonly stepReads?: Readonly<Record<string, string>>;
  readonly closed?: Shape;
}

interface LessonGradingConfig {
  readonly action?: string;
  readonly input: Shape;
  readonly reads?: Readonly<Record<string, string>>;
  readonly passOutcome: string;
  readonly passShape?: Shape;
  readonly failOutcome?: string;
  readonly failShape?: Shape;
}

interface LessonConfig {
  readonly mode: "native" | "interactive" | "collect" | "evaluate";
  readonly environment: EnvironmentDescriptor;
  readonly trials: TrialsPlan;
  readonly initial?: Fields;
  readonly schema?: LessonSchemaConfig;
  readonly grading?: LessonGradingConfig;
  readonly capture?: CaptureSpec;
  readonly labels?: readonly LabelRule[];
  readonly views?: readonly ViewSpec[];
  readonly participantReducers?: readonly Reducer[];
  readonly participantRules?: readonly Controller[];
}

interface LessonPlan extends Project {
  readonly mode: LessonConfig["mode"];
  readonly environment: EnvironmentDescriptor;
  readonly capture?: CaptureSpec;
  readonly labels: readonly LabelRule[];
  readonly views: readonly ViewSpec[];
}

export type {
  BatchManifest,
  BuilderRole,
  CaptureClass,
  CaptureSpec,
  EnvironmentConfig,
  EnvironmentDescriptor,
  ExaminerRole,
  LabelDecision,
  LabelMapping,
  LabelRule,
  LessonConfig,
  LessonGradingConfig,
  LessonPlan,
  LessonSchemaConfig,
  ParticipantRole,
  PrepareConfig,
  PreparePlan,
  Project,
  Receipt,
  Recipe,
  ServiceRole,
  Slot,
  Trial,
  TrialsConfig,
  TrialsPlan,
  ViewSpec,
  WorldRole,
};
