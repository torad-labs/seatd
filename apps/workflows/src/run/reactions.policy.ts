import {
  type CheckObjective,
  choose,
  type Duty,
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
  readonly proofs?: readonly Proof[];
  readonly finish?: number;
  readonly owner?: string;
  readonly invalidated?: string;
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
  return {
    phase: "pending",
    event: "program.started",
    cause: 0,
    deadline,
    remaining: 1 + (plan.objective.duties?.length ?? 0),
    state: {},
  };
}

function reduce(admission: Admission, before: Cut, { seq }: { seq: number }): Cut {
  const { plan } = admission;
  const { event } = before;
  const rule = plan.bank[event];
  if (plan.subscriptions[event] !== "root" || !rule) {
    throw new Error(`No control for root → ${event}`);
  }
  if (event === "program.started") {
    return issue(admission, before, { seq, id: rule.id, action: rule.intent, after: [] });
  }
  const state = { ...before.state, result: event };
  if (event !== "check.passed" || !before.receipt || before.rule === undefined) {
    return {
      ...before,
      state,
      phase: "closed",
      rule: rule.id,
      disposition: rule.intent,
      owner: admission.principal,
    };
  }
  const proofs = [
    ...(before.proofs ?? []),
    { id: before.rule, cause: before.cause, receipt: before.receipt },
  ];
  const frozen = { ...before, finish: before.finish ?? seq, proofs, state };
  const next = choose(plan.objective.duties ?? [], new Set(proofs.map((proof) => proof.id)));
  if (next) {
    return issue(admission, frozen, { ...next, seq });
  }
  if (before.remaining !== 0) {
    throw new Error("Unsatisfied settlement obligations");
  }
  return { ...frozen, phase: "closed", rule: rule.id, disposition: rule.intent };
}

interface IssueOptions extends Duty {
  seq: number;
}
function issue(admission: Admission, before: Cut, options: IssueOptions): Cut {
  const { binding, version, input } = admission;
  const { seq, id, action, after } = options;
  const state = { ...before.state, subject: input };
  const dependencies = before.proofs
    ?.filter((proof, index) => index === 0 || after.includes(proof.id))
    .map((proof) => ({ id: proof.id, cause: proof.cause, application: proof.receipt.application }));
  const payload = JSON.stringify({ subject: state.subject, dependencies });
  const request: Request = {
    run: binding.realm.run,
    operation: JSON.stringify(["root", before.cause, id, 0]),
    binding,
    action,
    payload,
    fingerprint: Bun.CryptoHasher.hash("sha256", payload, "hex"),
    inputVersion: version,
    family: "check",
  };
  const { receipt: _previous, ...cut } = before;
  return {
    ...cut,
    phase: "committed",
    state,
    cause: seq,
    remaining: before.remaining - 1,
    rule: id,
    request,
  };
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
  let event: Outcome = receipt.outcome;
  if (at >= before.deadline) {
    event = "check.unknown";
  }
  return { ...before, phase: "answered", cause: seq, event, receipt };
}

function invalidate(admission: Admission, before: Cut, input: Extract<Input, { kind: "invalidate" }>): Cut {
  let expected = admission.version;
  if (input.reason === "superseded") {
    expected += 1;
  }
  if (before.phase === "closed" || input.version < expected || !positive(input.version)) {
    throw new Error("Invalidation outside the active cut");
  }
  return {
    ...before,
    phase: "closed",
    invalidated: input.reason,
    disposition: "invalidated",
    owner: admission.principal,
  };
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
  if (input.kind === "invalidate") {
    return invalidate(admission, before, input);
  }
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
  if (input.kind === "receipt" && before.phase === "sent") {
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
