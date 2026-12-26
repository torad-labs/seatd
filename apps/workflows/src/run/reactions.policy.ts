import { routeAction } from "@seatd/workflow/authority";
import { verifyReactions } from "@seatd/workflow/reactions";
import { validOutput } from "@seatd/workflow/verify";
import { validateFindings } from "./assessment.policy.ts";
import { resolveChoice } from "./choice.policy.ts";
import { capture, nextEvidence } from "./evidence.policy.ts";
import { issue, matchesReceipt, propose, selected, settle, verifyOutcome } from "./proposal.policy.ts";
import type { Admission, Cut, Entry, Input, Receipt } from "./reactions.types.ts";

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function verifyTicket({ ticket, plan }: Admission): void {
  if (ticket === undefined) {
    return;
  }
  const schema = { id: "string", provider: "string", revision: "string", client: "string" } as const;
  if (
    !(plan.endpoint && validOutput(schema, ticket)) ||
    Object.keys(ticket).length !== Object.keys(schema).length ||
    [ticket.id, ticket.provider, ticket.revision, ticket.client].some(
      (name) => !name.trim() || name.includes("\0"),
    )
  ) {
    throw new Error("Invalid service ticket");
  }
}

function initial(admission: Admission, at: number): Cut {
  const { binding, objective, plan, principal, launchKey, input, version } = admission;
  verifyReactions(plan, objective);
  verifyTicket(admission);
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
  const { requires } = plan.objective;
  const base: Cut = {
    phase: "pending",
    event: "program.started",
    cause: 0,
    deadline,
    ...(plan.initial && { values: plan.initial }),
    remaining:
      (plan.objective.contract?.limit ?? plan.objective.criterion?.limit ?? 1) +
      (plan.objective.duties?.length ?? 0),
    state: {},
  };
  if (requires?.length) {
    return { ...base, phase: "waiting", frontier: { ports: requires, mailbox: [], consumed: [] } };
  }
  return base;
}

function terminal(event: string): "uncertain" | "expired" | "failure" {
  if (event === "check.unknown") {
    return "uncertain";
  }
  if (event === "check.expired") {
    return "expired";
  }
  return "failure";
}
function reduce(admission: Admission, before: Cut, { seq }: { seq: number }): Cut {
  const { plan } = admission;
  const { event } = before;
  if (plan.objective.contract && before.phase === "answered") {
    if (event === "check.unknown" || event === "check.expired" || event === "check.failed") {
      return { ...before, phase: "closed", owner: admission.principal, disposition: terminal(event) };
    }
    if (before.finish !== undefined) {
      return settle(admission, before, { seq, rule: before.selected ?? event });
    }
  }
  const rule = plan.bank[event];
  if (plan.subscriptions[event] !== (plan.objective.contract?.scope ?? "root") || !rule) {
    throw new Error(`No control for root → ${event}`);
  }
  if (typeof rule.intent !== "string") {
    return propose(admission, before, { seq, rule: { id: rule.id, when: rule.when, intent: rule.intent } });
  }
  return check(admission, before, { seq, rule: { id: rule.id, intent: rule.intent } });
}
function check(
  admission: Admission,
  before: Cut,
  { seq, rule }: { seq: number; rule: { id: string; intent: string } },
): Cut {
  const { plan } = admission;
  const { event } = before;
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
  const { criterion } = plan.objective;
  if (criterion && before.finish === undefined) {
    const assessments = [...(before.assessments ?? []), before.receipt];
    const { findings } = before.receipt;
    if (!(findings && criterion.fields.every((key) => findings[key] === true))) {
      if (assessments.length === criterion.limit) {
        return {
          ...before,
          assessments,
          phase: "closed",
          disposition: "exhausted",
          owner: admission.principal,
        };
      }
      return issue(
        admission,
        { ...before, assessments },
        { seq, id: before.rule, action: plan.objective.action, after: [] },
      );
    }
    return settle(
      admission,
      { ...before, assessments, remaining: before.remaining - (criterion.limit - assessments.length) },
      { seq, rule: rule.id },
    );
  }
  return settle(admission, before, { seq, rule: rule.id });
}
function answer(before: Cut, receipt: Receipt, { seq, at }: { seq: number; at: number }): Cut {
  if (!matchesReceipt(before.request, receipt)) {
    throw new Error("Conflicting application evidence");
  }
  let event = receipt.outcome;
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
  const { choice: _menu, ...cut } = before;
  return {
    ...cut,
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

function waiting(admission: Admission, before: Cut, step: StepOptions): Cut {
  const { frontier } = before;
  const { input, seq, at } = step;
  if (!frontier) {
    throw new Error("No registered evidence ports");
  }
  if (input.kind === "expire" && at >= before.deadline) {
    return { ...before, phase: "answered", event: "check.expired", cause: seq };
  }
  if (at >= before.deadline) {
    throw new Error("Evidence deadline elapsed");
  }
  if (input.kind === "observe") {
    return {
      ...before,
      frontier: capture(frontier, input.fact, {
        subject: admission.input,
        version: admission.version,
        ordinal: seq,
      }),
    };
  }
  const ready = nextEvidence(frontier);
  if (input.kind !== "reduce" || !ready) {
    throw new Error("No ready evidence");
  }
  const consumed = [...frontier.consumed, ready];
  const next = { ...before, frontier: { ...frontier, consumed } };
  if (consumed.length === frontier.ports.length) {
    return { ...next, phase: "pending", cause: seq };
  }
  return next;
}

function expired(step: StepOptions, cut: Cut): boolean {
  return step.input.kind === "expire" && step.at >= cut.deadline;
}
function dispatch(admission: Admission, before: Cut, seq: number): Cut {
  const { request } = before;
  if (
    request?.proposed !== undefined &&
    routeAction(admission.plan.objective, request.proposed) !== request.action
  ) {
    throw new Error("Action route changed before dispatch");
  }
  return { ...before, phase: "sent", cause: seq };
}

/** The committed claim precedes the external send. No transition back to committed exists. */
function advance(admission: Admission, before: Cut, step: StepOptions): Cut {
  const { input, at, seq } = step;
  if (input.kind === "invalidate") {
    return invalidate(admission, before, input);
  }
  if (before.phase === "choosing") {
    if (expired(step, before)) {
      const { choice: _menu, ...cut } = before;
      return { ...cut, phase: "closed", disposition: "expired", cause: seq, owner: admission.principal };
    }
    return selected(admission, resolveChoice(before, step), seq);
  }
  if (before.phase === "waiting") {
    return waiting(admission, before, step);
  }
  if (input.kind === "reduce" && ["pending", "answered"].includes(before.phase)) {
    return reduce(admission, before, { seq });
  }
  if (
    input.kind === "dispatch" &&
    before.phase === "committed" &&
    at < before.deadline &&
    JSON.stringify(input.binding) === JSON.stringify(admission.binding)
  ) {
    return dispatch(admission, before, seq);
  }
  if (input.kind === "receipt" && before.phase === "sent") {
    verifyOutcome(admission, before, input.receipt);
    validateFindings(admission, before, input.receipt);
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

export type { Admission, Binding, Cut, Entry, Receipt, Request } from "./reactions.types.ts";
export type { CommitOptions, History, Journal };
export { advance, initial, replay };
