import { routeAction } from "@seatd/program/authority";
import type { Controller } from "@seatd/program/reactions";
import { positive } from "@seatd/program/schema";
import { clearRetry, isReadyToDispatch, validateAndPlanRetry } from "./action-retry.policy.ts";
import { expireChoice, resolveChoice } from "./choice.policy.ts";
import { budgeted } from "./cluster-budget.policy.ts";
import { revisedFrontier } from "./evidence.policy.ts";
import { beginCleanup, drainFinalizers, finishCleanup, released } from "./finalizer.policy.ts";
import { advanceFinalizer } from "./finalizer-claim.policy.ts";
import { initial as initialCut, replayStart } from "./initial.policy.ts";
import { resolveAwakeable, settleQuiescentKeyedState, waiting } from "./keyed.policy.ts";
import { localStep } from "./local-step.policy.ts";
import { idleWindow, resumeWindow, terminal } from "./program-status.policy.ts";
import { propose, selected } from "./proposal.policy.ts";
import { checkCriterion, issue, matchesReceipt, settle } from "./proposal-issue.policy.ts";
import type { Admission, Cut, Entry, Input, Receipt } from "./reactions.types.ts";
import { acknowledge } from "./reply-handle.policy.ts";
import {
  advanceKeyedWithEpochRoll,
  type EpochHistory,
  replayEpochWithAdvance,
  rollClosedServiceRequest,
} from "./service-epoch.policy.ts";

const initial: typeof initialCut = initialCut;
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
  const { fact } = input;
  if (fact && input.version !== fact.version) {
    throw new Error("Invalid evidence version");
  }
  if (
    (before.phase === "closed" && before.cleanup !== "pending") ||
    input.version < expected ||
    !positive(input.version)
  ) {
    throw new Error("Invalidation outside the active cut");
  }
  const { choice: _menu, pendingDisposition: _pending, ...cut } = before;
  return {
    ...cut,
    ...(fact && { frontier: revisedFrontier(before.frontier, fact, input.reason) }),
    ...released(cut),
    phase: "closed",
    invalidated: input.reason,
    disposition: "invalidated",
    owner: admission.principal,
  };
}
type StepOptions = Omit<Entry, "cut"> & { isStale?: boolean };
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
  const { input } = step;
  if (input.kind === "invalidate") {
    return invalidate(admission, before, input);
  }
  if (input.kind === "claimFinalizer" || input.kind === "drainFinalizer") {
    return advanceFinalizer(admission, before, input);
  }
  if (input.kind === "keyed") {
    return advanceKeyedWithEpochRoll(admission, before, { input, step, reduce });
  }
  if (input.kind === "awake") {
    return resolveAwakeable(admission, before, { input, seq: step.seq, at: step.at, reduce });
  }
  return undefined;
}

function advanceCore(admission: Admission, before: Cut, step: StepOptions): Cut {
  const { input, at, seq } = step;
  if (input.kind === "reduce" && ["pending", "answered"].includes(before.phase)) {
    return reduce(admission, before, { seq, at });
  }
  if (input.kind === "dispatch" && isReadyToDispatch(admission, before, { binding: input.binding, at })) {
    return dispatch(admission, before, seq);
  }
  if (input.kind === "receipt" && before.phase === "sent") {
    const active = rollClosedServiceRequest(admission, before, { at });
    const retryIssue = validateAndPlanRetry(admission, active, { receipt: input.receipt, seq, at });
    if (retryIssue !== undefined) {
      return issue(admission, active, retryIssue);
    }
    return acknowledge(answer(clearRetry(active), input.receipt, { seq, at }));
  }
  if (input.kind === "unknown" && before.phase === "sent") {
    const active = clearRetry(rollClosedServiceRequest(admission, before, { at }));
    return acknowledge({ ...active, phase: "answered", cause: seq, event: "check.unknown" });
  }
  if (input.kind === "expire" && before.phase === "committed" && at >= before.deadline) {
    const active = clearRetry(rollClosedServiceRequest(admission, before, { at }));
    return acknowledge({ ...active, phase: "answered", cause: seq, event: "check.expired" });
  }
  throw new Error(`Cannot ${input.kind} at ${before.phase} for ${admission.binding.realm.run}`);
}

/** The committed claim precedes the external send. No transition back to committed exists. */
function advance(admission: Admission, before: Cut, step: StepOptions): Cut {
  if (step.input.kind === "lateReceipt") {
    return before;
  }
  if (step.input.kind === "settleCleanup") {
    let pending = before;
    if (before.phase === "closed" && before.cleanup === undefined) {
      pending = beginCleanup(before);
    }
    return finishCleanup(pending, step.input);
  }
  const current = resumeWindow(admission, before, step);
  const transitioned = localStep(admission, current, {
    step,
    apply: () => transition(admission, current, step),
  });
  const drained = settleQuiescentKeyedState(admission, transitioned, step.seq);
  let next = idleWindow(budgeted(admission, drained, step));
  if (next.phase === "answered" && next.forbidden !== undefined && next.cause === step.seq) {
    next = idleWindow(rollClosedServiceRequest(admission, next, { at: step.at }));
  }
  if (
    !admission.isLegacyReduction &&
    before.phase !== "closed" &&
    admission.principal === "host" &&
    (admission.plan.endpoint !== undefined ||
      (admission.plan.caps?.length ?? 0) > 0 ||
      (admission.plan.objective.extension?.ports.length ?? 0) > 0)
  ) {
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
  readonly legacyThrough?: number;
  readonly clusterThrough?: number;
  readonly turnThrough?: number;
  readonly admission: Admission;
  readonly started: number;
  readonly entries: readonly Entry[];
}

/** Full histories and archived windows replay exactly the same transitions. */
function replay(history: History): Cut {
  const cut = replayEpochWithAdvance(
    {
      ...history,
      fromSeq: 1,
      baseCut: replayStart(history),
      seenKeys: [],
    },
    advance,
  );
  if (cut.phase !== "closed") {
    throw new Error(`Incomplete history at ${history.entries.length}: ${cut.phase}`);
  }
  return cut;
}

function replayEpoch(history: EpochHistory): Cut {
  return replayEpochWithAdvance(history, advance);
}

export type {
  Admission,
  Binding,
  CommitOptions,
  Cut,
  Entry,
  Journal,
  Receipt,
  Request,
} from "./reactions.types.ts";
export type { History };
export { advance, initial, replay, replayEpoch };
