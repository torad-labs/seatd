import { routeAction } from "@seatd/program/authority";
import { initialMonitors } from "@seatd/program/monitor";
import { type Controller, verifyReactions } from "@seatd/program/reactions";
import { validateFindings } from "./assessment.policy.ts";
import { resolveChoice } from "./choice.policy.ts";
import { beginCleanup, cancelAllAwakeables, drainFinalizers, finishCleanup, handleDrainFinalizer } from "./finalizer.policy.ts";
import { expireChoice, handleKeyed, resolveAwakeable, waiting } from "./keyed.policy.ts";
import { localStep } from "./local-step.policy.ts";
import { idleWindow, resumeWindow, terminal } from "./program-status.policy.ts";
import { propose, selected, verifyOutcome } from "./proposal.policy.ts";
import { checkCriterion, issue, matchesReceipt, settle } from "./proposal-issue.policy.ts";
import type { Admission, Cut, Entry, Input, KeyedScopeState, Receipt } from "./reactions.types.ts";

import { acknowledge } from "./reply-handle.policy.ts";
import { verifyServices, verifyTicket } from "./service-ticket.policy.ts";

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function initialScopes(plan: Admission["plan"]): Record<string, KeyedScopeState> | undefined {
  const keyedEntries = (plan.scopes ?? []).filter((entry) => entry.kind === "keyed");
  if (keyedEntries.length > 0) {
    return Object.fromEntries(keyedEntries.map((entry) => [entry.id, { epoch: 0, supersededKeys: [] }]));
  }
  return undefined;
}

function initial(admission: Admission, at: number): Cut {
  const { binding, objective, plan, principal, launchKey, input, version } = admission;
  verifyReactions(plan, objective);
  verifyTicket(admission);
  verifyServices(admission);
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
  let monitors: Cut["monitors"];
  if (plan.specs?.length) {
    monitors = initialMonitors(plan.specs);
  }
  const keyedScopes = initialScopes(plan);
  const base: Cut = {
    ...(objective.mode !== undefined && { mode: objective.mode }),
    phase: "pending",
    event: "program.started",
    cause: 0,
    deadline,
    ...(plan.initial && { values: plan.initial }),
    ...(monitors !== undefined && { monitors }),
    ...(keyedScopes !== undefined && { keyedScopes }),
    remaining:
      (plan.objective.contract?.limit ?? plan.objective.criterion?.limit ?? 1) +
      (plan.objective.duties?.length ?? 0),
    state: {},
  };
  if (requires?.length) {
    return idleWindow({
      ...base,
      phase: "waiting",
      frontier: { ports: requires, mailbox: [], consumed: [] },
    });
  }
  return base;
}

function reduce(admission: Admission, before: Cut, { seq, at }: { seq: number; at: number }): Cut {
  const { plan } = admission;
  const { event } = before;
  if (plan.objective.contract && before.phase === "answered") {
    if (event === "check.unknown" || event === "check.expired" || event === "check.failed") {
      const finalizers = drainFinalizers(before.finalizers);
      return {
        ...before,
        ...(finalizers !== undefined && { finalizers }),
        phase: "closed",
        owner: admission.principal,
        disposition: terminal(event),
      };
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
    const controller: Controller = { ...rule, intent: rule.intent };
    return propose(admission, before, { seq, at, rule: controller });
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
    const finalizers = drainFinalizers(before.finalizers);
    return {
      ...before,
      ...(finalizers !== undefined && { finalizers }),
      state,
      phase: "closed",
      rule: rule.id,
      disposition: rule.intent,
      owner: admission.principal,
    };
  }
  const { criterion } = plan.objective;
  if (criterion && before.finish === undefined) {
    return checkCriterion(admission, before, { seq, ruleId: rule.id, criterion });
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
  return {
    ...before,
    phase: "answered",
    cause: seq,
    event,
    receipt,
    ...(receipt.fields !== undefined && { eventPayload: receipt.fields }),
  };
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
  const finalizers = drainFinalizers(cut.finalizers);
  const awakeables = cancelAllAwakeables(cut.awakeables);
  return {
    ...cut,
    ...(finalizers !== undefined && { finalizers }),
    ...(awakeables !== undefined && { awakeables }),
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

function advanceSpecial(admission: Admission, before: Cut, step: StepOptions): Cut | undefined {
  const { input, at, seq } = step;
  if (input.kind === "invalidate") {
    return invalidate(admission, before, input);
  }
  if (input.kind === "drainFinalizer") {
    return handleDrainFinalizer(before, input.id);
  }
  if (input.kind === "keyed") {
    return handleKeyed(admission, before, { input, seq, at, reduce });
  }
  if (input.kind === "awake") {
    return resolveAwakeable(admission, before, { input, seq, at, reduce });
  }
  return undefined;
}

function advanceCore(admission: Admission, before: Cut, step: StepOptions): Cut {
  const { input, at, seq } = step;
  if (input.kind === "reduce" && ["pending", "answered"].includes(before.phase)) {
    return reduce(admission, before, { seq, at });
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
    return acknowledge(answer(before, input.receipt, { seq, at }));
  }
  if (input.kind === "unknown" && before.phase === "sent") {
    return acknowledge({ ...before, phase: "answered", cause: seq, event: "check.unknown" });
  }
  if (input.kind === "expire" && before.phase === "committed" && at >= before.deadline) {
    return acknowledge({ ...before, phase: "answered", cause: seq, event: "check.expired" });
  }
  throw new Error(`Cannot ${input.kind} at ${before.phase} for ${admission.binding.realm.run}`);
}

/** The committed claim precedes the external send. No transition back to committed exists. */
function advance(admission: Admission, before: Cut, step: StepOptions): Cut {
  if (step.input.kind === "lateReceipt") {
    return before;
  }
  if (step.input.kind === "settleCleanup") {
    return finishCleanup(before, step.input.result);
  }
  const current = resumeWindow(admission, before, step);
  const next = idleWindow(localStep(admission, current, step, () => transition(admission, current, step)));
  if (before.phase !== "closed" && admission.principal === "host" &&
      (admission.plan.endpoint || admission.plan.caps?.length)) {
    return beginCleanup(next);
  }
  return next;
}

function transition(admission: Admission, before: Cut, step: StepOptions): Cut {
  const special = advanceSpecial(admission, before, step);
  if (special !== undefined) {
    return special;
  }
  if (before.phase === "choosing") {
    if (step.input.kind === "expire" && step.at >= before.deadline) {
      return expireChoice(admission, before, step.seq);
    }
    return selected(admission, resolveChoice(before, step), { seq: step.seq, at: step.at });
  }
  if (before.phase === "waiting") {
    return waiting(admission, before, { step, reduce });
  }
  return advanceCore(admission, before, step);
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
    if (entry.input.kind === "lateReceipt") {
      const prior=entries[entry.input.dispatch-1];
      if (!prior || prior.seq>=entry.seq || prior.input.kind!=="dispatch" ||
          !matchesReceipt(prior.cut.request,entry.input.receipt)) {
        throw new Error("Late receipt has no matching dispatch");
      }
      verifyOutcome(admission,prior.cut,entry.input.receipt);
    }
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
