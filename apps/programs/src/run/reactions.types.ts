import type {
  CheckObjective,
  Exit,
  Fields,
  MonitorRuntimeState,
  ProgramPlan,
  Ticket,
} from "@seatd/program/reactions";
import type { ChildResult } from "./child-result.types.ts";
import type { Frontier, Observation } from "./evidence.policy.ts";

interface Binding {
  readonly launch: string;
  readonly realm: { readonly run: string; readonly id: string; readonly revision: number };
  readonly child: string;
  readonly generation: number;
}

interface Admission {
  readonly isLegacyReduction?: true;
  readonly serviceTickets?: Readonly<Record<string, Ticket>>;
  /** Some service client's ID holds a dot. An older run without this mark replays its requests without a ticket. */
  readonly hasDottedServices?: true;
  readonly ticket?: Ticket;
  readonly run?: string;
  readonly principal: string;
  readonly launchKey: string;
  readonly binding: Binding;
  readonly input: string;
  readonly inputFields?: Fields;
  readonly version: number;
  readonly plan: ProgramPlan;
  readonly objective: CheckObjective;
}

interface Request {
  readonly attachment?: { readonly port: string; readonly producer?: string };
  readonly ticket?: Ticket;
  readonly run: string;
  readonly operation: string;
  readonly binding: Binding;
  readonly proposed?: string;
  readonly action: string;
  readonly payload: string;
  readonly fingerprint: string;
  readonly inputVersion: number;
  readonly family: string;
}

interface Receipt {
  readonly assisted?: true;
  readonly attachment?: {
    readonly child: string;
    readonly digest: string;
    readonly epoch: number;
    readonly isSettled: boolean;
    readonly status: ChildResult["status"];
    readonly reference?: string;
  };
  readonly served?: string;
  readonly findings?: Readonly<Record<string, boolean>>;
  readonly request: Request;
  readonly application: string;
  readonly outcome: string;
  readonly fields?: Fields;
}

interface Address {
  readonly run: string;
  readonly decision: string;
  readonly revision: number;
  readonly checkpoint: string;
}

interface Menu extends Address {
  readonly policyMode?: string;
  readonly isLearningAllowed?: boolean;
  readonly role: string;
  readonly options: readonly string[];
  readonly context: Fields;
}

interface Selection extends Address {
  readonly option: string;
}

interface FinalizerRecord {
  readonly id: string;
  readonly seq: number;
  readonly action: string;
  readonly cap?: string;
  readonly scopeId?: string;
  readonly scopeKey?: string;
  readonly epoch: number;
  readonly arguments?: Fields;
  readonly lateReads?: Readonly<Record<string, string>>;
  readonly request?: Request;
  readonly receipt?: Receipt;
  readonly status: "armed" | "draining" | "drained";
}

interface AwakeableRecord {
  readonly submission?: { readonly operation: string; readonly action: string; readonly accepted: string };
  readonly token: string;
  readonly port: string;
  readonly ruleId: string;
  readonly epoch: number;
  readonly scopeId?: string;
  readonly scopeKey?: string;
  readonly deadline: number;
  readonly onExpire: Exit;
  readonly status: "pending" | "resolved" | "expired" | "cancelled";
  readonly payload?: Fields;
}

interface TimerRecord {
  readonly id: string;
  readonly ruleId: string;
  readonly epoch: number;
  readonly scopeId?: string;
  readonly scopeKey?: string;
  readonly deadline: number;
  readonly after: Exit;
  readonly eventPayload: Fields;
  readonly status: "pending" | "fired" | "cancelled";
}

interface KeyedScopeState {
  readonly activeKey?: string;
  readonly epoch: number;
  readonly supersededKeys: readonly string[];
}

interface ArchivedReply {
  readonly eventId?: string;
  readonly scope: string;
  readonly key: string;
  readonly event: string;
  readonly seq: number;
  readonly payload: Fields;
}

interface MicrostepRecord {
  readonly from: string;
  readonly port: string;
  readonly rule: string;
  readonly payload: Fields;
}

interface CleanupInput {
  readonly kind: "settleCleanup";
  readonly result: "proven" | "failed";
  /** Absent in older journals, where a failed cleanup replaced a pending success with failure. */
  readonly isResultKept?: true;
}

type Input =
  | {
      readonly kind: "select";
      readonly servedCheckpoint?: string;
      readonly selection: Selection;
      readonly actor: string;
    }
  | { readonly kind: "observe"; readonly fact: Observation }
  | {
      readonly kind: "invalidate";
      readonly gap?: string;
      readonly reason: "withdrawn" | "superseded" | "corrected" | "cancelled";
      readonly fact?: Observation;
      readonly version: number;
    }
  | CleanupInput
  | { readonly kind: "reduce" }
  | { readonly kind: "dispatch"; readonly binding: Binding; readonly turn?: string | null }
  | { readonly kind: "receipt"; readonly receipt: Receipt }
  | { readonly kind: "lateReceipt"; readonly receipt: Receipt; readonly dispatch: number }
  | { readonly kind: "awake"; readonly token: string; readonly payload: Fields }
  | {
      readonly kind: "keyed";
      readonly eventId?: string;
      readonly scope: string;
      readonly key: string;
      readonly event: string;
      readonly payload: Fields;
    }
  | { readonly kind: "claimFinalizer"; readonly id: string; readonly binding: Binding }
  | { readonly kind: "drainFinalizer"; readonly id: string; readonly receipt?: Receipt }
  | { readonly kind: "unknown" }
  | { readonly kind: "expire" };

interface Proof {
  readonly id: string;
  readonly cause: number;
  readonly receipt: Receipt;
}

interface Cut {
  readonly retry?: {
    readonly attempt: number;
    readonly notBefore: number;
    readonly arguments?: Fields;
  };
  readonly clusterStartedAt?: number;
  readonly clusterActions?: Readonly<Record<string, number>>;
  readonly runDeadline?: number;
  readonly cleanup?: "pending" | "proven" | "failed";
  readonly pendingDisposition?: "success" | "graduated";
  readonly returned?: Fields[string];
  readonly terminalLabel?: string;
  readonly serviceEpoch?: number;
  readonly mode?: "attended" | "service" | "autonomous";
  readonly choice?: Menu;
  readonly selection?: Selection;
  readonly actor?: string;
  readonly choices?: number;
  readonly policyChoices?: Readonly<Record<string, number>>;
  readonly forbidden?: string;
  readonly assessments?: readonly Receipt[];
  readonly frontier?: Frontier;
  readonly proofs?: readonly Proof[];
  readonly finish?: number;
  readonly requestedDisposition?: "graduated";
  readonly owner?: string;
  readonly invalidated?: string;
  readonly monitors?: Readonly<Record<string, MonitorRuntimeState>>;
  readonly finalizers?: readonly FinalizerRecord[];
  readonly awakeables?: Readonly<Record<string, AwakeableRecord>>;
  readonly timer?: TimerRecord;
  readonly keyedScopes?: Readonly<Record<string, KeyedScopeState>>;
  readonly queuedKeyed?: readonly Extract<Input, { kind: "keyed" }>[];
  readonly activeScopeId?: string;
  readonly archivedReplies?: readonly ArchivedReply[];
  readonly microsteps?: readonly MicrostepRecord[];
  readonly eventPayload?: Fields;
  readonly phase: "waiting" | "choosing" | "pending" | "committed" | "sent" | "answered" | "closed";
  readonly event: string;
  readonly values?: Fields;
  readonly selected?: string;
  readonly reducer?: string;
  readonly proof?: string;
  readonly cause: number;
  readonly deadline: number;
  readonly remaining: number;
  readonly state: { readonly subject?: string; readonly result?: string };
  readonly request?: Request;
  readonly receipt?: Receipt;
  readonly rule?: string;
  readonly disposition?: string;
  readonly ruleFailure?: { readonly event: string; readonly message: string };
}

interface Entry {
  readonly compact?: true;
  readonly seq: number;
  readonly at: number;
  readonly input: Input;
  readonly cut: Cut;
}

interface CommitOptions {
  serviceLaunch?: Binding | undefined;
  input: Input;
  at: number;
}
interface Journal {
  admission(run: string): Admission;
  read(run: string): { revision: number; cut: Cut };
  commit(run: string, revision: number, options: CommitOptions): Cut | undefined;
}

export type {
  Admission,
  ArchivedReply,
  AwakeableRecord,
  Binding,
  CleanupInput,
  CommitOptions,
  Cut,
  Entry,
  FinalizerRecord,
  Input,
  Journal,
  KeyedScopeState,
  Menu,
  MicrostepRecord,
  Receipt,
  Request,
  Selection,
  TimerRecord,
};
