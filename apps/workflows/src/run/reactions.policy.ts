import {
  type CheckObjective,
  type EventName,
  type Outcome,
  type ReactionPlan,
  verifyReactions,
} from "@seatd/workflow/reactions";
import { validOutput } from "@seatd/workflow/verify";

interface Binding {
  readonly launch: string;
  readonly realm: { readonly run: string; readonly id: string; readonly revision: number };
  readonly child: string;
  readonly generation: number;
}

interface Admission {
  readonly principal: string;
  readonly launchKey: string;
  readonly binding: Binding;
  readonly input: string;
  readonly version: number;
  readonly plan: ReactionPlan;
  readonly objective: CheckObjective;
}

interface Request {
  readonly run: string;
  readonly operation: string;
  readonly binding: Binding;
  readonly action: string;
  readonly payload: string;
  readonly fingerprint: string;
  readonly inputVersion: number;
  readonly family: "check";
}

interface Receipt {
  readonly request: Request;
  readonly application: string;
  readonly outcome: Extract<Outcome, "check.passed" | "check.failed">;
}

type Input =
  | { readonly kind: "reduce" }
  | { readonly kind: "dispatch"; readonly binding: Binding }
  | { readonly kind: "receipt"; readonly receipt: Receipt }
  | { readonly kind: "unknown" }
  | { readonly kind: "expire" };

interface Cut {
  readonly phase: "pending" | "committed" | "sent" | "answered" | "closed";
  readonly event: EventName;
  readonly cause: number;
  readonly deadline: number;
  readonly remaining: number;
  readonly state: { readonly subject?: string; readonly result?: Outcome };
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

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function initial(admission: Admission, at: number): Cut {
  const { binding, objective, plan, principal, launchKey, input, version } = admission;
  verifyReactions(plan, objective);
  const deadline = at + objective.timeoutMs;
  const names = [principal, launchKey, binding.launch, binding.child, binding.realm.id, binding.realm.run];
  if (
    !(
      names.every((name) => typeof name === "string" && name.length > 0 && !name.includes("\0")) &&
      [version, binding.generation, binding.realm.revision, deadline].every(positive) &&
      Number.isSafeInteger(at)
    ) ||
    at < 0 ||
    typeof input !== "string"
  ) {
    throw new Error("Invalid check admission");
  }
  return { phase: "pending", event: "program.started", cause: 0, deadline, remaining: 1, state: {} };
}

function reduce(admission: Admission, before: Cut, { seq }: { seq: number }): Cut {
  const { plan, binding, version, input } = admission;
  const { event } = before;
  const rule = plan.bank[event];
  if (plan.subscriptions[event] !== "root" || !rule) {
    throw new Error(`No control for root → ${event}`);
  }
  if (event !== "program.started") {
    const state = { ...before.state, result: event };
    return { ...before, state, phase: "closed", rule: rule.id, disposition: rule.intent };
  }
  const state = { subject: input };
  const payload = JSON.stringify({ subject: state.subject });
  const request: Request = {
    run: binding.realm.run,
    operation: JSON.stringify(["root", before.cause, rule.id, 0]),
    binding,
    action: rule.intent,
    payload,
    fingerprint: Bun.CryptoHasher.hash("sha256", payload, "hex"),
    inputVersion: version,
    family: "check",
  };
  return { ...before, phase: "committed", state, cause: seq, remaining: 0, rule: rule.id, request };
}

function answer(before: Cut, receipt: Receipt, { seq, at }: { seq: number; at: number }): Cut {
  const fields = 3;
  if (
    !(
      validOutput({ application: "string", outcome: "string", request: "object" }, receipt) &&
      receipt.application
    ) ||
    Object.keys(receipt).length !== fields ||
    JSON.stringify(before.request) !== JSON.stringify(receipt.request) ||
    !(receipt.outcome === "check.passed" || receipt.outcome === "check.failed")
  ) {
    throw new Error("Conflicting application evidence");
  }
  if (before.phase !== "sent") {
    return before;
  }
  let event: Outcome = receipt.outcome;
  if (at >= before.deadline) {
    event = "check.unknown";
  }
  return { ...before, phase: "answered", cause: seq, event, receipt };
}

type StepOptions = Omit<Entry, "cut">;
interface CommitOptions {
  input: Input;
  at: number;
}
interface Journal {
  read(run: string): { revision: number; cut: Cut };
  commit(run: string, revision: number, options: CommitOptions): Cut | undefined;
}

/** The committed claim precedes the external send. No transition back to committed exists. */
function advance(admission: Admission, before: Cut, step: StepOptions): Cut {
  const { input, at, seq } = step;
  if (input.kind === "reduce" && (before.phase === "pending" || before.phase === "answered")) {
    return reduce(admission, before, { seq });
  }
  if (
    input.kind === "dispatch" &&
    before.phase === "committed" &&
    at < before.deadline &&
    JSON.stringify(input.binding) === JSON.stringify(admission.binding)
  ) {
    return { ...before, phase: "sent", cause: seq };
  }
  if (input.kind === "receipt" && before.phase !== "pending" && before.phase !== "committed") {
    return answer(before, input.receipt, { seq, at });
  }
  if (input.kind === "unknown" && before.phase === "sent") {
    return { ...before, phase: "answered", cause: seq, event: "check.unknown" };
  }
  if (input.kind === "expire" && before.phase === "committed" && at >= before.deadline) {
    return { ...before, phase: "answered", cause: seq, event: "check.expired" };
  }
  throw new Error(`Cannot ${input.kind} at ${before.phase} for ${admission.binding.realm.run}`);
}

interface History {
  readonly admission: Admission;
  readonly started: number;
  readonly entries: readonly Entry[];
}

/** Data only. Never accept a dispatcher, database connection or executable plan. */
function replay(history: History): Cut {
  const { admission, started, entries } = history;
  let cut = initial(admission, started);
  for (const [index, entry] of entries.entries()) {
    const expected = advance(admission, cut, entry);
    if (entry.seq !== index + 1 || JSON.stringify(expected) !== JSON.stringify(entry.cut)) {
      throw new Error(`Diverged after ${index}: ${cut.event} → ${expected.rule}, cause ${cut.cause}`);
    }
    cut = expected;
  }
  if (cut.phase !== "closed") {
    throw new Error(`Incomplete history at ${entries.length}: ${cut.phase}`);
  }
  return cut;
}

export type { Admission, Binding, CommitOptions, Cut, Entry, History, Journal, Receipt, Request };
export { advance, initial, replay };
