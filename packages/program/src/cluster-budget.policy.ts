import { compareKey } from "./field-schema.policy.ts";
import {
  type Capability,
  type ClusterSpec,
  type Contract,
  MAX_REQUESTS,
  type ProgramPlan,
} from "./program-data.types.ts";

const defaultActions = 64;
const defaultTimeoutMs = 60_000;

/** Only the outer units contribute to the root ceiling. A nested unit never adds to its parent's allowance. */
function aggregateBudget(clusters: readonly ClusterSpec[] = []): { maxActions: number; timeoutMs: number } {
  if (clusters.length === 0) {
    return { maxActions: defaultActions, timeoutMs: defaultTimeoutMs };
  }
  const nested = new Set(clusters.flatMap((unit) => unit.children ?? []));
  let maxActions = 0;
  let timeoutMs = 0;
  for (const unit of clusters) {
    if (!nested.has(unit.name)) {
      maxActions += unit.budget.maxActions;
      timeoutMs = Math.max(timeoutMs, unit.budget.timeoutMs);
    }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Invalid aggregate cluster deadline");
  }
  return { maxActions: Math.min(MAX_REQUESTS, maxActions), timeoutMs };
}

interface Membership {
  readonly caps?: readonly Capability[] | undefined;
  readonly clusters?: readonly ClusterSpec[] | undefined;
  readonly objective: { readonly contract?: Contract };
}

function actionNames(cap: Exclude<Capability, { kind: "daemon-stream" }>): readonly string[] {
  if (cap.kind === "service") {
    return cap.actions;
  }
  return cap.endpoint.actions;
}

function owns(cap: Capability, action: string): boolean {
  if (cap.kind === "daemon-stream") {
    return false;
  }
  const names = actionNames(cap);
  if (!action.includes(".")) {
    return names.includes(action);
  }
  return (
    action.startsWith(`${cap.id}.`) &&
    (names.includes(action) || names.includes(action.slice(cap.id.length + 1)))
  );
}

function budgetOwners(plan: Membership, action: string, ruleId?: string): readonly ClusterSpec[] {
  if (!plan.clusters?.length) {
    return [];
  }
  if (ruleId !== undefined) {
    const declared = plan.clusters.filter((unit) => unit.ruleIds?.includes(ruleId));
    if (declared.length > 0) {
      return declared.toSorted((a, b) => compareKey(a.name, b.name));
    }
  }
  const owners = new Set((plan.caps ?? []).filter((cap) => owns(cap, action)).map((cap) => cap.id));
  const explicit = plan.objective.contract?.effects[action]?.cap;
  if (explicit !== undefined) {
    owners.add(explicit);
  }
  // A capability-only group meters its whole binding. A cluster declaring
  // its own rules borrows a service only for those rules, not for root calls.
  const services = new Set((plan.caps ?? []).filter((cap) => cap.kind === "service").map((cap) => cap.id));
  const selected = plan.clusters.filter((unit) =>
    unit.caps.some(
      (cap) => owners.has(cap) && (ruleId === undefined || unit.ruleIds === undefined || !services.has(cap)),
    ),
  );
  return selected.toSorted((a, b) => compareKey(a.name, b.name));
}
function clustersForAction(plan: ProgramPlan, action: string, ruleId?: string): readonly ClusterSpec[] {
  if (
    ruleId !== undefined &&
    plan.objective.duties?.some((duty) => duty.id === ruleId && duty.action === action)
  ) {
    return [];
  }
  return budgetOwners(plan, action, ruleId);
}

export { aggregateBudget, budgetOwners, clustersForAction };
