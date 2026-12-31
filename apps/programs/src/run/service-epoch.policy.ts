import { resumeBudget } from "./cluster-budget.policy.ts";
import { handleKeyed } from "./keyed.policy.ts";
import { verifyLateReceipt } from "./late-receipt.policy.ts";
import { rememberKey, workingSet } from "./reaction-window.policy.ts";
import type { Admission, Cut, Entry, FinalizerRecord, Input } from "./reactions.types.ts";

const TERMINAL_EXIT_ACTIONS = new Set(["waitExit", "kill", "stop", "close"]);

interface ServiceEpochSummary {
  readonly epoch: number;
  readonly fromSeq: number;
  readonly throughSeq: number;
  readonly closedRequests: number;
  readonly archivedAt: number;
}

interface ReplayWindow {
  readonly legacyThrough?: number;
  readonly clusterThrough?: number;
  readonly turnThrough?: number;
  readonly fromSeq: number;
  readonly baseCut: Cut;
  readonly seenKeys: readonly string[];
  readonly priorDispatches?: Readonly<Record<number, Entry>>;
  readonly admission: Admission;
  readonly started: number;
  readonly entries: readonly Entry[];
}

interface EpochHistory extends ReplayWindow {
  readonly epoch: number;
  readonly throughSeq: number;
  readonly closedRequests: number;
}

function bareFinalizerVerb(action: string): string {
  const dot = action.lastIndexOf(".");
  if (dot < 0) {
    return action;
  }
  return action.slice(dot + 1);
}

function isDrainedTerminalExitWitness(entry: FinalizerRecord): boolean {
  return (
    entry.status === "drained" &&
    entry.request !== undefined &&
    entry.receipt !== undefined &&
    TERMINAL_EXIT_ACTIONS.has(bareFinalizerVerb(entry.action))
  );
}

function compactServiceFinalizers(finalizers: Cut["finalizers"]): Cut["finalizers"] {
  if (finalizers === undefined) {
    return undefined;
  }
  const latestExitByAction = new Map<string, number>();
  for (const [index, entry] of finalizers.entries()) {
    if (isDrainedTerminalExitWitness(entry)) {
      latestExitByAction.set(entry.request?.action ?? entry.action, index);
    }
  }
  const kept = finalizers.filter(
    (entry, index) =>
      entry.status !== "drained" || latestExitByAction.get(entry.request?.action ?? entry.action) === index,
  );
  if (kept.length === 0) {
    return undefined;
  }
  return kept;
}

function isServiceEpochRollable(admission: Admission): boolean {
  return (
    !admission.isLegacyReduction &&
    admission.objective.mode === "service" &&
    admission.plan.objective.contract !== undefined
  );
}

function serviceEpochAllowance(admission: Admission): {
  readonly epochCeiling: number;
  readonly dutiesReserve: number;
  readonly initialRemaining: number;
} {
  const epochCeiling =
    admission.plan.objective.contract?.limit ?? admission.plan.objective.criterion?.limit ?? 1;
  const dutiesReserve = admission.plan.objective.duties?.length ?? 0;
  return { epochCeiling, dutiesReserve, initialRemaining: epochCeiling + dutiesReserve };
}

function rollServiceEpoch(admission: Admission, cut: Cut, options: { readonly at: number }): Cut {
  const { initialRemaining } = serviceEpochAllowance(admission);
  const nextEpoch = (cut.serviceEpoch ?? 1) + 1;
  const {
    choices: _choices,
    policyChoices: _policyChoices,
    clusterActions: _clusterActions,
    finalizers: priorFinalizers,
    ...rest
  } = cut;
  const compactedFinalizers = compactServiceFinalizers(priorFinalizers);
  return {
    ...rest,
    serviceEpoch: nextEpoch,
    remaining: initialRemaining,
    ...(cut.clusterStartedAt !== undefined && { clusterStartedAt: options.at }),
    ...(compactedFinalizers !== undefined && { finalizers: compactedFinalizers }),
  };
}

function rollClosedServiceRequest(admission: Admission, before: Cut, options: { readonly at: number }): Cut {
  if (!isServiceEpochRollable(admission) || before.finish !== undefined) {
    return before;
  }
  const { dutiesReserve } = serviceEpochAllowance(admission);
  if (before.remaining > dutiesReserve) {
    return before;
  }
  return rollServiceEpoch(admission, before, options);
}

function resolveEpochPriorDispatch(history: ReplayWindow, dispatchSeq: number): Entry | undefined {
  if (dispatchSeq >= history.fromSeq) {
    return history.entries[dispatchSeq - history.fromSeq];
  }
  return history.priorDispatches?.[dispatchSeq];
}

function prepareEpochEntryCut(
  history: ReplayWindow,
  cut: Cut,
  step: { readonly index: number; readonly expectedSeq: number; readonly entry: Entry },
): { readonly before: Cut; readonly reducer: Admission } {
  const { admission, started, entries } = history;
  let before = cut;
  if (step.expectedSeq - 1 === history.clusterThrough) {
    before = resumeBudget(admission, before, started, entries.slice(0, step.index));
  }
  if (step.entry.input.kind === "lateReceipt") {
    if (step.entry.input.dispatch >= step.entry.seq) {
      throw new Error("Late receipt has no matching dispatch");
    }
    const prior = resolveEpochPriorDispatch(history, step.entry.input.dispatch);
    verifyLateReceipt(admission, prior, step.entry.input.receipt, history.turnThrough);
  }
  if (step.expectedSeq - 1 < (history.legacyThrough ?? 0)) {
    return { before, reducer: { ...admission, isLegacyReduction: true } };
  }
  return { before, reducer: admission };
}

function replayEpochWithAdvance(
  history: ReplayWindow,
  advanceStep: (admission: Admission, before: Cut, step: Omit<Entry, "cut"> & { isStale?: boolean }) => Cut,
): Cut {
  const { entries, fromSeq } = history;
  let cut = history.baseCut;
  const seen = new Set<string>(history.seenKeys);
  for (const [index, entry] of entries.entries()) {
    const expectedSeq = fromSeq + index;
    const { before, reducer } = prepareEpochEntryCut(history, cut, { index, expectedSeq, entry });
    const isStale = rememberKey(seen, before, entry.input);
    const next = advanceStep(reducer, before, { ...entry, isStale });
    let expected = next;
    if (entry.compact) {
      expected = workingSet(before, next);
    }
    if (entry.seq !== expectedSeq || JSON.stringify(expected) !== JSON.stringify(entry.cut)) {
      throw new Error(
        `Diverged after ${expectedSeq - 1}: ${before.event} → ${expected.rule}, cause ${before.cause}`,
      );
    }
    cut = expected;
  }
  return cut;
}

function advanceKeyedWithEpochRoll(
  admission: Admission,
  before: Cut,
  options: {
    readonly input: Extract<Input, { kind: "keyed" }>;
    readonly step: Omit<Entry, "cut"> & { readonly isStale?: boolean };
    reduce(admission: Admission, before: Cut, step: { readonly seq: number; readonly at: number }): Cut;
  },
): Cut {
  const { input, step, reduce } = options;
  const { seq, at } = step;
  const isStale =
    step.isStale ?? before.keyedScopes?.[input.scope]?.supersededKeys.includes(input.key) ?? false;
  // Only a wake that actually displaces work closes the prior request.
  // Queued wakes retain the current epoch until the outstanding receipt lands.
  return handleKeyed(admission, before, {
    input,
    seq,
    at,
    isStale,
    reduce(context: Admission, activated: Cut, position: Pick<Entry, "seq" | "at">): Cut {
      let active = activated;
      if (before.phase === "committed" || before.phase === "sent") {
        active = rollClosedServiceRequest(context, activated, { at });
      }
      return reduce(context, active, position);
    },
  });
}

export type { EpochHistory, ServiceEpochSummary };
export { advanceKeyedWithEpochRoll, replayEpochWithAdvance, rollClosedServiceRequest, serviceEpochAllowance };
