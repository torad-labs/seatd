/** Version 1 is data only. IDs index the corresponding record, never a path or executable. */
type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type Output = Readonly<Record<string, Json>>;
type ResultSchema = Readonly<Record<string, "boolean" | "number" | "string" | "array" | "object" | "json">>;

interface Artifact {
  /** Self-contained Bun ESM program: one JSON request on stdin, one JSON answer on stdout. */
  readonly code: string;
  readonly sha256: string;
}

interface WorkflowTranslator {
  readonly facts?: readonly string[];
  readonly interfaces?: readonly string[];
  /** Published interfaces seatd does not own: each versioned name with the facts it promises. */
  readonly contracts?: Readonly<Record<string, readonly string[]>>;
  /** The names of the facts `artifact` may publish. Never a core fact's: a program's word is not evidence. */
  readonly derives?: readonly string[];
  /** A pinned reducer over the frames of each pipe the run reads, called once for each. */
  readonly artifact?: Artifact;
}

/** What a translator program is given for each frame, in order. It must be pure: a restart runs it again. */
interface TranslatorStep {
  readonly state: Json;
  readonly frame: Output;
}

interface TranslatorAnswer {
  /** Kept with the cursor and handed to the next frame. */
  readonly state?: Json;
  readonly facts?: readonly { readonly fact: string; readonly payload: Output }[];
}

/** Where a field of a migrated output comes from: a field of the old output, or a value written here. */
type FieldSource = { readonly from: string } | { readonly value: Json };

interface CounterMove {
  /** The old plan's names. */
  readonly node: string;
  readonly outcome: string;
  /** Absent: the edge is gone, and its budget with it. */
  readonly to?: { readonly node: string; readonly outcome: string };
  /** Traversals already spent; never fewer than the run has made. */
  readonly used?: number;
}

/** How a run pinned to another plan is carried into this one. Data only, checked before any of it is applied. */
interface PlanMigration {
  /** The digest of the plan the run has now. */
  readonly from: string;
  /** Old node ids that have another name here. */
  readonly nodes?: Readonly<Record<string, string>>;
  /** By this plan's node id. A field not listed keeps its old value. */
  readonly outputs?: Readonly<Record<string, Readonly<Record<string, FieldSource>>>>;
  readonly counters?: readonly CounterMove[];
}

interface SessionTemplate {
  readonly adapter: string;
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly workspace: "isolated" | "shared";
  readonly interfaces: readonly string[];
  readonly actions: readonly string[];
}

interface WorkflowRead {
  readonly node: string;
  /** "$" reads the entire accepted object; "$outcome" reads the chosen edge label. */
  readonly field: string;
  readonly fallback?: Json;
}

interface WorkflowEdge {
  readonly outcome: string;
  readonly target: string;
  /** At most max traversals, then redirect to exhausted instead. */
  readonly max?: number;
  readonly exhausted?: string;
}

interface Invocation {
  /** Digest of the pinned operation, inputs and accepted versions supplied by the coordinator. */
  readonly fingerprint?: string;
  readonly id: string;
  readonly inputs: readonly Json[];
}

interface CallResult {
  readonly outcome: string;
  readonly output: Output;
}

interface Step {
  readonly edges: readonly WorkflowEdge[];
  readonly reads: readonly WorkflowRead[];
  readonly requires: readonly string[];
  readonly result: ResultSchema;
}

interface Wait extends Step {
  readonly deadlineMs: number;
  /** Total attempts, including the first. Never repeat an uncertain effect. */
  readonly attempts: number;
}

/** A reader is not a session template. It has neither argv nor a control capability. */
interface ObserveNode extends Wait {
  readonly kind: "observe";
  readonly directory: string;
  readonly source: string;
  readonly after: number;
  readonly fact: string;
}

interface AgentNode extends Wait {
  readonly recovery?: "retry-only";
  readonly kind: "agent";
  readonly session: string;
  readonly prompt: string;
  /** The roles that may steer this step's running turn, besides the host. Absent: nobody may. */
  readonly steers?: readonly string[];
}

interface GateNode extends Wait {
  readonly kind: "human";
  readonly role: string;
  readonly protects: readonly WorkflowRead[];
}

/** A keyed retry must present the original durable invocation ID. Absence means reconcile. */
type ActivityEffect = "read" | "keyed" | "reconcile";

interface CallNode extends Wait {
  readonly recovery?: "retry-only";
  readonly diagnostic?: "stderr";
  readonly kind: "activity" | "decision";
  readonly effect?: ActivityEffect;
  readonly outcomes: readonly string[];
  readonly artifact: Artifact;
}

interface CaseNode extends Wait {
  readonly kind: "decide";
  readonly pool: readonly string[];
  readonly outcomes: readonly string[];
}

interface BranchNode extends Step {
  readonly kind: "branch";
  /** Compare reads[0] to equals, optionally negated. */
  readonly equals: string | boolean;
  readonly isNegated: boolean;
}

interface ForkNode extends Step {
  readonly kind: "fork";
  /** Edges launch all branches; each edge outcome names its final member. */
  readonly join: string;
}

interface JoinNode extends Wait {
  readonly kind: "join";
  readonly mode: "all" | "any";
  readonly members: readonly string[];
}

interface TerminalNode extends Step {
  readonly kind: "end" | "abort";
  readonly reason?: string;
}

type WorkflowNode =
  | AgentNode
  | ObserveNode
  | GateNode
  | CallNode
  | CaseNode
  | BranchNode
  | ForkNode
  | JoinNode
  | TerminalNode;

interface WorkflowFact extends CallResult {
  readonly observation?: { readonly ndjson: string };
  readonly journal?: {
    readonly source: string;
    readonly sender: string;
    readonly actionId: string;
    readonly generation: number;
    readonly ndjson: string;
    /** The steers the coordinator sent into the turn, as it sent them. */
    readonly steers?: readonly { readonly id: string; readonly text: string }[];
  };
  readonly node: string;
  readonly role?: string;
}

interface WorkflowCase {
  readonly name: string;
  readonly initial?: readonly WorkflowFact[];
  readonly facts: readonly WorkflowFact[];
  /** Ordered effect node ids, including repeated activations. */
  readonly effects: readonly string[];
  readonly terminal: "end" | "abort";
}

interface WorkflowPlan {
  /** Optional unattended failure handling; without it interventions remain manual. */
  readonly resolver?: {
    readonly pool: readonly string[];
    readonly attempts: number;
    readonly deadlineMs: number;
  };
  readonly version: 1;
  readonly name: string;
  /**
   * The seat group every session of the run starts in, whichever step or resolver starts it. The daemon judges the
   * name. Absent: each session runs under its own scope's caps alone.
   */
  readonly group?: string;
  readonly start: string;
  readonly nodes: Readonly<Record<string, WorkflowNode>>;
  readonly sessions: Readonly<Record<string, SessionTemplate>>;
  readonly cases: readonly WorkflowCase[];
  readonly translator?: WorkflowTranslator;
  readonly migrations?: readonly PlanMigration[];
}

interface Diagnostic {
  readonly code: string;
  readonly message: string;
  readonly trace: readonly string[];
}

interface Demand {
  readonly sessions: number;
  readonly slots: number;
  readonly escalations: number;
}

type Verification =
  | {
      readonly ok: true;
      readonly plan: WorkflowPlan;
      readonly demand: Demand;
      readonly proved: readonly string[];
      readonly assumptions: readonly string[];
      readonly cases: readonly string[];
    }
  | { readonly ok: false; readonly diagnostics: readonly Diagnostic[] };

export type {
  ActivityEffect,
  AgentNode,
  Artifact,
  BranchNode,
  CallNode,
  CallResult,
  CaseNode,
  CounterMove,
  Demand,
  Diagnostic,
  FieldSource,
  ForkNode,
  GateNode,
  Invocation,
  JoinNode,
  Json,
  ObserveNode,
  Output,
  PlanMigration,
  ResultSchema,
  SessionTemplate,
  TerminalNode,
  TranslatorAnswer,
  TranslatorStep,
  Verification,
  WorkflowCase,
  WorkflowEdge,
  WorkflowFact,
  WorkflowNode,
  WorkflowPlan,
  WorkflowRead,
  WorkflowTranslator,
};
