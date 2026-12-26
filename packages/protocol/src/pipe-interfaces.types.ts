type EvidenceKind = "protocol" | "transcript" | "process" | "inferred" | "read";
type CoreInterface =
  | "process@1"
  | "conversation@1"
  | "prompt@1"
  | "task@1"
  | "tool@1"
  | "usage@1"
  | "drain@1"
  | "progress@1";
type InterfaceName = CoreInterface | `${string}/${string}@${number}`;
type Fields = Readonly<Record<string, unknown>>;

/** The object payload subset of JSON Schema understood by the host. */
interface PayloadSchema {
  readonly type: "object";
  readonly required?: readonly string[];
  readonly properties?: Readonly<
    Record<
      string,
      { readonly type: "string" | "integer" | "number" | "boolean" | "object" | "array" | "null" }
    >
  >;
}
interface AdapterCatalog {
  readonly adapter: string;
  readonly revision: string;
  readonly interfaces: readonly InterfaceName[];
  readonly facts: Readonly<Record<string, PayloadSchema>>;
  readonly actions: Readonly<Record<string, PayloadSchema>>;
  readonly evidenceKinds: readonly EvidenceKind[];
}

interface AdapterFact {
  readonly id: string;
  readonly generation: number;
  readonly revision: string;
  readonly parents: readonly string[];
  readonly evidence: EvidenceKind;
  readonly name: string;
  readonly payload: Fields;
}

type InputState =
  | "accepted"
  | "dispatched"
  | "entered"
  | "absorbed"
  | "requeued"
  | "withdrawn"
  | "dropped"
  | "uncertain";
type TurnStatus = "succeeded" | "failed" | "interrupted" | "incomplete" | "requeued" | "lost" | "replaced";
interface PromptIdentity {
  prompt: string;
  native: string;
  call: string;
  kind: "permission" | "question";
}

interface TokenParts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWritten: number;
}

interface CorePayloads {
  processStarted: { process: string; parent: string | null };
  processExited: { process: string; code: number };
  outputClosed: { process: string; isComplete: boolean };
  launcherClosed: { isComplete: boolean };
  input: { input: string; status: InputState; turn?: string };
  turnOpened: { turn: string; opener: string | null };
  turnEnded: {
    turn: string;
    opener: string | null;
    contributors: readonly string[];
    unconfirmed: readonly string[];
    status: TurnStatus;
    reply: string | null;
    /** What the program said of a turn that did not succeed. */
    detail?: string;
  };
  /**
   * A piece of what the model writes in its turn, as it comes. The turn's end says what its reply was. With `isEnd` the
   * message it is of is whole, and what the model writes next is another.
   */
  said: { turn: string; kind: "text" | "thinking"; text: string; isEnd?: boolean };
  interruptAcknowledged: { turn: string };
  promptOpened: PromptIdentity & {
    owner: string;
    /** The subagent that asks, whose prompt may outlive the turn; absent for one of the turn's own. */
    agent?: string;
    /** Asked while no turn ran, so it is over with none; absent for one of a turn's own. */
    isBetweenTurns?: true;
    delegate?: string;
    capability?: string;
    tool?: string;
    title?: string;
    input?: Fields;
    callFingerprint?: string;
    /** The answers it wants that are secret, by name: the program is given them, and no record is. */
    secretAnswers?: string[];
  };
  promptSettled: PromptIdentity & {
    outcome: "answered" | "allowed" | "denied" | "withdrawn" | "lost";
    actor?: string;
    capability?: string;
  };
  taskStarted: {
    task: string;
    kind: "foreground" | "background" | "subagent" | "workflow";
    parent: string;
    owner: string;
    title?: string;
    stop?: string;
  };
  taskEnded: { task: string; status: "succeeded" | "failed" | "stopped" | "lost" };
  toolStarted: { call: string; tool: string; turn: string | null; input?: Fields };
  toolEnded: { call: string; result: "ok" | "error" | "lost"; output?: string };
  usage: {
    quantity: number;
    unit: string;
    scope: string;
    mode: "cumulative" | "incremental" | "snapshot";
    measurement: "context" | "spend" | "tokens" | "time";
    provenance: string;
    model?: string;
    /** The most there can be, such as the size of the model's context. */
    limit?: number;
    /** Model capacity, even when this measurement says nothing of how much context is filled. */
    contextWindow?: number;
    /** Tokens by kind. A quantity may count more than these. */
    parts?: TokenParts;
  };
  queue: { action: string; status: "queued" | "removed" };
  drain: { barrier: "transport" | "settlement" | "handover" };
  progress: { metric: string; value: number };
}
type CoreFact = {
  [K in keyof CorePayloads]: AdapterFact & { readonly name: K; readonly payload: Readonly<CorePayloads[K]> };
}[keyof CorePayloads];

export type {
  AdapterCatalog,
  AdapterFact,
  CoreFact,
  CoreInterface,
  CorePayloads,
  EvidenceKind,
  Fields,
  InterfaceName,
  PayloadSchema,
  TokenParts,
};
