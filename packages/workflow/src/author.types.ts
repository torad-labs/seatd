import type {
  ActivityEffect,
  CallNode,
  Json,
  SessionTemplate,
  WorkflowCase,
  WorkflowEdge,
  WorkflowNode,
  WorkflowPlan,
  WorkflowRead,
  WorkflowTranslator,
} from "./plan.types.ts";

type Duration = number | `${number}${"ms" | "s" | "m" | "h" | "d"}`;
type Link = Omit<WorkflowEdge, "outcome">;
type Next = () => Link;
type SourceCall = Omit<CallNode, "artifact"> & { readonly run: Implementation | "publish-verified" };
type SourceNode = Exclude<WorkflowNode, CallNode> | SourceCall;
type SourceTranslator = Omit<WorkflowTranslator, "artifact"> & {
  /** `(step: TranslatorStep) => TranslatorAnswer`, bundled and pinned like a decision. */
  readonly run?: Implementation;
};
type SourcePlan = Omit<WorkflowPlan, "nodes" | "translator"> & {
  readonly nodes: Readonly<Record<string, SourceNode>>;
  readonly translator?: SourceTranslator;
};

interface Implementation {
  readonly file: string;
  readonly entry: string;
}

interface WorkflowOptions {
  /** The seat group every session of the run starts in. */
  group?: string;
  translator?: SourceTranslator;
  migrations?: WorkflowPlan["migrations"];
  cases?: readonly WorkflowCase[];
  resolver?: { pool: readonly Session[]; attempts: number; deadlineMs: number };
}

interface Session {
  readonly name: string;
  readonly template: SessionTemplate;
}

interface Graph {
  readonly nodes: Map<string, SourceNode>;
  readonly sessions: Map<string, SessionTemplate>;
  serial: number;
}

interface Fragment {
  emit(graph: Graph, next: Next): Link;
}

interface ReadRef extends WorkflowRead {
  or(fallback: Json): WorkflowRead;
}

type Fields<R> = ReadRef & { readonly [K in keyof R]: ReadRef };

interface Predicate {
  readonly read: WorkflowRead;
  readonly equals: string | boolean;
  readonly isNegated: boolean;
}

type Condition = WorkflowRead | Predicate;

interface NamedStep extends Fragment {
  readonly id: string;
  readonly entry?: string;
}

interface Producer<R, O extends string = string> extends NamedStep {
  readonly output: Fields<R>;
  readonly outcome: { is(label: O): Predicate };
}

interface Human<R> extends Producer<R> {
  readonly receipt: string;
  readonly passed: Predicate;
}

interface Inputs {
  readonly reads?: readonly WorkflowRead[];
  readonly requires?: readonly string[];
  readonly attempts?: number;
}

interface WaitOptions<R> extends Inputs {
  readonly result?: R;
  readonly deadline: Duration;
}

interface ReviewOptions {
  readonly session: Session;
  readonly prompt?: string;
  readonly deadline: Duration;
  readonly attempts?: number;
}

interface CheckOptions {
  /** Only for programs whose stderr is safe to share with workflow readers and resolvers. */
  readonly diagnostic?: "stderr";
  readonly run: Implementation;
  readonly deadline: Duration;
  readonly attempts?: number;
  readonly effect?: ActivityEffect;
}

interface AgentOptions<R> extends WaitOptions<R> {
  readonly recovery?: "retry-only";
  readonly session: Session;
  readonly prompt?: string;
  /** The roles that may steer the running turn; `[]` lets only the host. Absent: nobody may. */
  readonly steers?: readonly string[];
  readonly verifier?: ReviewOptions;
  readonly check?: CheckOptions;
}

interface CallOptions<R, O extends string> extends Inputs {
  readonly recovery?: "retry-only";
  /** Only for programs whose stderr is safe to share with workflow readers and resolvers. */
  readonly diagnostic?: "stderr";
  readonly result?: R;
  readonly deadline?: Duration;
  readonly outcomes?: readonly O[];
  readonly run: Implementation;
}

interface RepeatOptions {
  readonly max: number;
  readonly exhausted: Fragment;
}

interface ParallelOptions {
  readonly deadline: Duration;
  readonly mode?: "all" | "any";
  readonly failed?: Fragment;
  readonly cancelled?: Fragment;
  readonly replaced?: Fragment;
  readonly resolved?: Fragment;
}

interface Delays {
  readonly deadlineMs: number;
  readonly attempts: number;
  readonly reads: readonly WorkflowRead[];
  readonly requires: readonly string[];
}

export type {
  AgentOptions,
  CallOptions,
  Condition,
  Delays,
  Duration,
  Fields,
  Fragment,
  Graph,
  Human,
  Implementation,
  Inputs,
  Link,
  NamedStep,
  Next,
  ParallelOptions,
  Predicate,
  Producer,
  ReadRef,
  RepeatOptions,
  Session,
  SourceNode,
  SourcePlan,
  WaitOptions,
  WorkflowOptions,
};
