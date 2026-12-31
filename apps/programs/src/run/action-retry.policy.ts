import { evalExpr } from "@seatd/program/expr-eval";
import { type ActionRetrySpec, clustersForAction, type Fields } from "@seatd/program/reactions";
import { validateFindings } from "./assessment.policy.ts";
import { verifyOutcome } from "./contract-evidence.policy.ts";
import type { Admission, Binding, Cut, Receipt } from "./reactions.types.ts";

interface RetrySchedule {
  readonly attempt: number;
  readonly notBefore: number;
  readonly arguments?: Fields;
}

function retrySpecOf(admission: Admission, actionName: string): ActionRetrySpec | undefined {
  return admission.plan.objective.contract?.effects[actionName]?.retry;
}

function initialRetryState(
  admission: Admission,
  actionName: string,
  args: Fields | undefined,
): RetrySchedule | undefined {
  if (retrySpecOf(admission, actionName) === undefined) {
    return undefined;
  }
  return {
    attempt: 0,
    notBefore: 0,
    ...(args !== undefined && { arguments: args }),
  };
}

function retryOutcomesFor(
  admission: Admission,
  actionName: string,
  retry: ActionRetrySpec,
): readonly string[] {
  if (retry.retryOutcomes !== undefined) {
    return retry.retryOutcomes;
  }
  const outcomes = admission.plan.objective.contract?.effects[actionName]?.outcomes ?? {};
  return Object.keys(outcomes).slice(1);
}

function computeRetryDelayMs(retry: ActionRetrySpec, completedAttempt: number): number {
  const multiplier = retry.multiplier ?? 1;
  const scaled = retry.backoffMs * multiplier ** completedAttempt;
  if (retry.maxBackoffMs !== undefined) {
    return Math.min(scaled, retry.maxBackoffMs);
  }
  return scaled;
}

function hasClusterBudgetForRetry(admission: Admission, before: Cut, notBefore: number): boolean {
  if (before.request === undefined || before.clusterStartedAt === undefined) {
    return true;
  }
  const groups = clustersForAction(admission.plan, before.request.action, before.rule);
  for (const { name, budget } of groups) {
    const used = before.clusterActions?.[name] ?? 0;
    if (used >= budget.maxActions || notBefore >= before.clusterStartedAt + budget.timeoutMs) {
      return false;
    }
  }
  return true;
}

function matchesRetryPredicate(
  admission: Admission,
  before: Cut,
  options: { readonly declaredAction: string; readonly retry: ActionRetrySpec; readonly receipt: Receipt },
): boolean {
  const { declaredAction, retry, receipt } = options;
  if (!retryOutcomesFor(admission, declaredAction, retry).includes(receipt.outcome)) {
    return false;
  }
  if (retry.when === undefined) {
    return true;
  }
  return (
    evalExpr(retry.when, {
      state: before.values ?? {},
      event: receipt.fields ?? {},
    }) === true
  );
}

function nextRetryAttempt(
  admission: Admission,
  before: Cut,
  options: { readonly receipt: Receipt; readonly at: number },
): RetrySchedule | undefined {
  const { request } = before;
  if (!request || request.attachment !== undefined || options.at >= before.deadline) {
    return undefined;
  }
  const declaredAction = request.proposed ?? request.action;
  const retry = retrySpecOf(admission, declaredAction);
  if (retry === undefined) {
    return undefined;
  }
  const currentAttempt = before.retry?.attempt ?? 0;
  const nextAttempt = currentAttempt + 1;
  if (nextAttempt >= retry.maxAttempts) {
    return undefined;
  }
  const dutiesReserve = admission.plan.objective.duties?.length ?? 0;
  if (before.remaining <= dutiesReserve) {
    return undefined;
  }
  if (!matchesRetryPredicate(admission, before, { declaredAction, retry, receipt: options.receipt })) {
    return undefined;
  }
  const delayMs = computeRetryDelayMs(retry, currentAttempt);
  const notBefore = options.at + delayMs;
  if (notBefore >= before.deadline || !hasClusterBudgetForRetry(admission, before, notBefore)) {
    return undefined;
  }
  return {
    attempt: nextAttempt,
    notBefore,
    ...(before.retry?.arguments !== undefined && { arguments: before.retry.arguments }),
  };
}

function clearRetry(before: Cut): Cut {
  if (before.retry === undefined) {
    return before;
  }
  const { retry: _cleared, ...rest } = before;
  return rest;
}

function isReadyToDispatch(
  admission: Admission,
  before: Cut,
  options: { readonly binding: Binding; readonly at: number },
): boolean {
  if (before.phase !== "committed" || options.at >= before.deadline) {
    return false;
  }
  if (before.retry !== undefined && options.at < before.retry.notBefore) {
    return false;
  }
  return JSON.stringify(options.binding) === JSON.stringify(admission.binding);
}

function retryIssueOptionsFor(
  admission: Admission,
  before: Cut,
  options: { readonly receipt: Receipt; readonly seq: number; readonly at: number },
):
  | {
      readonly seq: number;
      readonly id: string;
      readonly action: string;
      readonly arguments?: Fields;
      readonly retrySchedule: RetrySchedule;
      readonly after: readonly never[];
    }
  | undefined {
  const retrySchedule = nextRetryAttempt(admission, before, { receipt: options.receipt, at: options.at });
  if (!(retrySchedule && before.request && before.rule !== undefined)) {
    return undefined;
  }
  const action = before.request.proposed ?? before.request.action;
  const { arguments: args } = retrySchedule;
  return {
    seq: options.seq,
    id: before.rule,
    action,
    ...(args !== undefined && { arguments: args }),
    retrySchedule,
    after: [],
  };
}

function validateAndPlanRetry(
  admission: Admission,
  before: Cut,
  options: { readonly receipt: Receipt; readonly seq: number; readonly at: number },
): ReturnType<typeof retryIssueOptionsFor> {
  verifyOutcome(admission, before, options.receipt);
  validateFindings(admission, before, options.receipt);
  return retryIssueOptionsFor(admission, before, options);
}

export type { RetrySchedule };
export { clearRetry, initialRetryState, isReadyToDispatch, nextRetryAttempt, validateAndPlanRetry };
