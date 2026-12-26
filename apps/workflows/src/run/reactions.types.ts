import type { CheckObjective, Fields, ReactionPlan, Ticket } from "@seatd/workflow/reactions";
import type { Frontier, Observation } from "./evidence.policy.ts";

interface Binding {
  readonly launch: string;
  readonly realm: { readonly run: string; readonly id: string; readonly revision: number };
  readonly child: string;
  readonly generation: number;
}

interface Admission {
  readonly ticket?: Ticket;
  readonly run?: string;
  readonly principal: string;
  readonly launchKey: string;
  readonly binding: Binding;
  readonly input: string;
  readonly version: number;
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
}

interface Request {
  readonly ticket?: Ticket;
  readonly run: string;
  readonly operation: string;
  readonly binding: Binding;
  readonly action: string;
  readonly payload: string;
  readonly fingerprint: string;
  readonly inputVersion: number;
  readonly family: string;
}

interface Receipt {
  readonly served?: string;
  readonly findings?: Readonly<Record<string, boolean>>;
  readonly request: Request;
  readonly application: string;
  readonly outcome: string;
  readonly fields?: Fields;
}

type Input =
  | { readonly kind: "observe"; readonly fact: Observation }
  | {
      readonly kind: "invalidate";
      readonly reason: "withdrawn" | "superseded" | "cancelled";
      readonly version: number;
    }
  | { readonly kind: "reduce" }
  | { readonly kind: "dispatch"; readonly binding: Binding }
  | { readonly kind: "receipt"; readonly receipt: Receipt }
  | { readonly kind: "unknown" }
  | { readonly kind: "expire" };

interface Proof {
  readonly id: string;
  readonly cause: number;
  readonly receipt: Receipt;
}
interface Cut {
  readonly assessments?: readonly Receipt[];
  readonly frontier?: Frontier;
  readonly proofs?: readonly Proof[];
  readonly finish?: number;
  readonly owner?: string;
  readonly invalidated?: string;
  readonly phase: "waiting" | "pending" | "committed" | "sent" | "answered" | "closed";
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
}

interface Entry {
  readonly seq: number;
  readonly at: number;
  readonly input: Input;
  readonly cut: Cut;
}

export type { Admission, Binding, Cut, Entry, Input, Receipt, Request };
