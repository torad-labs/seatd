import type { Fields } from "@seatd/program/reactions";
import { resolveCapabilityAction } from "./cluster-order.policy.ts";
import { handleDrainFinalizer, nextFinalizer } from "./finalizer.policy.ts";
import { matchesReceipt } from "./proposal-issue.policy.ts";
import type { Admission, Binding, Cut, FinalizerRecord, Input, Request } from "./reactions.types.ts";
import { ticketFor } from "./service-ticket.policy.ts";
import { digest } from "./values.policy.ts";

const FINALIZER_SUCCESS_OUTCOMES = new Set(["check.passed", "terminal.exited", "turn.completed"]);
const FINALIZER_SUCCESS_SUFFIXES = [
  ".passed",
  ".completed",
  ".succeeded",
  ".ok",
  ".done",
  ".clean",
  ".reset",
  ".closed",
  ".released",
  ".stopped",
  ".drained",
];

function isAcceptedOutcome(outcome: string, declaredSuccess?: string): boolean {
  if (declaredSuccess !== undefined) {
    return outcome === declaredSuccess;
  }
  if (FINALIZER_SUCCESS_OUTCOMES.has(outcome)) {
    return true;
  }
  return FINALIZER_SUCCESS_SUFFIXES.some((suffix) => outcome.endsWith(suffix));
}

type FinalizerInput = Extract<Input, { kind: "claimFinalizer" | "drainFinalizer" }>;

function finalizerAction(entry: FinalizerRecord): string {
  if (entry.cap !== undefined && !entry.action.startsWith(`${entry.cap}.`)) {
    return `${entry.cap}.${entry.action}`;
  }
  return entry.action;
}

function expectedSuccess(admission: Admission, action: string): string | undefined {
  const { plan } = admission;
  if (plan.caps?.length) {
    const routed = resolveCapabilityAction(plan.caps, action);
    if (!routed || routed.capability.kind === "daemon-stream") {
      throw new Error(`Unknown capability action ${action}`);
    }
    const outcomes = routed.capability.endpoint?.outcomes;
    return (outcomes?.[routed.action] ?? outcomes?.[action])?.success;
  }
  const outcomes = plan.endpoint?.outcomes;
  return (outcomes?.[action] ?? outcomes?.[action.slice(action.indexOf(".") + 1)])?.success;
}

interface ClaimFinalizerOptions {
  readonly binding: Binding;
  readonly values: Fields | undefined;
}

function resolveFinalizerArguments(
  admission: Admission,
  entry: FinalizerRecord,
  values: Fields | undefined,
): Fields | undefined {
  if (!entry.lateReads) {
    return entry.arguments;
  }
  const merged: Record<string, Fields[string]> = { ...(entry.arguments ?? {}) };
  const currentValues = values ?? admission.plan.initial ?? {};
  for (const [target, source] of Object.entries(entry.lateReads)) {
    const resolved = currentValues[source];
    if (resolved !== undefined) {
      merged[target] = resolved;
    }
  }
  if (Object.keys(merged).length === 0) {
    return undefined;
  }
  return merged;
}

function claim(
  admission: Admission,
  entry: FinalizerRecord,
  { binding, values }: ClaimFinalizerOptions,
): Request {
  if (entry.request) {
    throw new Error("Finalizer already claimed");
  }
  if (!admission.plan.caps?.length && JSON.stringify(binding) !== JSON.stringify(admission.binding)) {
    throw new Error("Finalizer binding changed");
  }
  const action = finalizerAction(entry);
  const ticket = ticketFor(admission, action);
  const resolvedArguments = resolveFinalizerArguments(admission, entry, values);
  const payload = JSON.stringify({
    subject: admission.input,
    ...(resolvedArguments !== undefined && { arguments: resolvedArguments }),
  });
  return {
    run: admission.run ?? admission.binding.realm.run,
    operation: JSON.stringify(["onExit", entry.id, entry.epoch]),
    binding,
    action,
    payload,
    fingerprint: digest([payload]),
    inputVersion: admission.version,
    family: entry.action,
    ...(ticket && { ticket }),
  };
}

function advanceFinalizer(admission: Admission, before: Cut, input: FinalizerInput): Cut {
  const top = nextFinalizer(before, input.id);
  let updated: FinalizerRecord;
  if (input.kind === "claimFinalizer") {
    updated = {
      ...top,
      request: claim(admission, top, { binding: input.binding, values: before.values }),
    };
  } else {
    const { receipt } = input;
    if (
      !receipt &&
      (admission.isLegacyReduction || !(admission.plan.endpoint || admission.plan.caps?.length))
    ) {
      return handleDrainFinalizer(before, top.id);
    }
    if (!top.request || top.receipt || !receipt || !matchesReceipt(top.request, receipt)) {
      throw new Error("Missing or conflicting finalizer application receipt");
    }
    updated = { ...top, receipt };
    if (isAcceptedOutcome(receipt.outcome, expectedSuccess(admission, top.request.action))) {
      updated = { ...updated, status: "drained" };
    }
  }
  const finalizers = (before.finalizers ?? []).map((entry) => {
    if (entry === top) {
      return updated;
    }
    return entry;
  });
  return { ...before, finalizers };
}

export { advanceFinalizer, claim, finalizerAction, isAcceptedOutcome };
