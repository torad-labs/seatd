import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CallResult, Json, Output, WorkflowPlan } from "@seatd/workflow/plan";

interface Prompt {
  readonly id: string;
  readonly fact: string;
  readonly prompt: string;
  readonly native: string;
  readonly call: string;
  readonly kind: "permission" | "question";
  /** The subagent that asked, when it was not the agent's own turn. */
  readonly agent?: string;
  readonly callFingerprint?: string;
  readonly title?: string;
  readonly tool?: string;
  readonly input?: Readonly<Record<string, unknown>>;
  answer?: JsonObject | undefined;
  refusals?: JsonObject[];
  receipt?: string | undefined;
  outcome?: string;
}

interface Proof {
  action?: number;
  input?: string;
  turn?: string;
  opening?: string;
  entry?: string;
  prompts: Prompt[];
  steers?: Steer[];
}

/** Words the host or a role the step names sent into its running turn. Only these may share its reply. */
interface Steer {
  readonly id: string;
  readonly text: string;
  readonly actor: Principal;
  /** What the pipe's ledger answered; until then it may not have been sent. */
  receipt?: string;
  /** The journal's own record of it, and of the turn it joined. */
  action?: number;
  entry?: string;
  isRefused?: boolean;
}

type Principal =
  | { kind: "host" }
  | { kind: "role"; role: string }
  | { kind: "seat"; seat: string; episode: string };
interface Version {
  node: string;
  version: number;
}
interface Acceptance extends CallResult {
  readonly node: string;
  readonly version: number;
  readonly activation: number;
  readonly sources: Version[];
  readonly actor?: Principal;
  readonly evidence?: string;
}

interface Branch {
  readonly fork: number;
  readonly member: string;
}
interface Activation {
  readonly id: number;
  readonly node: string;
  readonly branch?: Branch;
  readonly inputs: Json[];
  readonly sources: Version[];
  readonly visible: Version[];
  phase: "ready" | "executing" | "waiting" | "forked" | "accepted" | "cancelled";
  deadline: number | null;
  attempts: number;
  hasSubstitute?: boolean;
  result?: number;
}

interface Intervention {
  readonly id: string;
  readonly activation: number;
  readonly reason: string;
  readonly inputs: Json[];
  readonly sources: Version[];
  readonly role?: string;
  readonly outcomes: readonly string[];
  deadline: number | null;
  answer?: { actor: Principal; result: CallResult };
  isExpired?: boolean;
  isWithdrawn?: boolean;
}

type EffectState = "intended" | "fenced" | "actuated" | "uncertain" | "settled" | "revoked";
interface Effect {
  readonly id: string;
  readonly activation: number;
  readonly node: string;
  readonly attempt: number;
  readonly fingerprint: string;
  /** External key stays fixed across attempts; id identifies a single fenced attempt. */
  readonly invocation?: string;
  readonly inputs: Json[];
  readonly sources: Version[];
  readonly deadline: number;
  readonly recovery?: {
    readonly failed: string;
    readonly caseId: string;
    /** Which brief it was given. An action that is already journaled must keep matching its exact input. */
    readonly format?: "object" | "repair";
    /** Why the step cannot be run again, said in the brief so that nobody asks for it. */
    readonly noRetry?: string;
  };
  readonly kind: "agent" | "decision" | "activity" | "escalation" | "observe";
  facts?: Output[];
  readonly session?: string;
  state: EffectState;
  readonly proof: Proof;
  fleetAttempt?: number;
  bundle?: string;
  verifier?: { node: string; id: string };
  isLaunched?: boolean;
  reason?: string;
  /** What last kept the coordinator from going on with it, until it does. */
  fault?: string | undefined;
  receipt?: CallResult;
  source?: string;
  episode?: string;
  origin?: string;
  generation?: number;
  child?: number;
  seat?: string;
  journal?: string;
  binding?: string;
  workspace?: string;
  /** Where the volume its workspace is on was mounted. */
  mount?: string | undefined;
  /** Where the daemon put its session, even one that never ran, as it said when the session was over. */
  folder?: string | undefined;
  cleanup?: "required" | "settled";
  evidence?: string;
}

interface Graph {
  readonly id: string;
  plan: WorkflowPlan;
  digest: string;
  readonly created: number;
  status: "running" | "end" | "abort" | "cancelled";
  reason?: string;
  readonly activations: Activation[];
  readonly accepted: Acceptance[];
  readonly cases: Intervention[];
  caseEvents?: { kind: "opened" | "expired"; id: string }[];
  readonly effects: Effect[];
  readonly counters: Record<string, number>;
  readonly migrations: {
    from: string;
    to: string;
    at: number;
    /** Accepted outputs the plan gave another shape, each by digest before and after. */
    changes?: { version: number; node: string; before: string; after: string }[];
  }[];
}

export type {
  Acceptance,
  Activation,
  Branch,
  Effect,
  Graph,
  Intervention,
  Principal,
  Prompt,
  Proof,
  Steer,
  Version,
};
