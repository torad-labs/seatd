import type { Capability, ClusterSpec, Contract, ProgramPlan } from "./program-data.types.ts";
import { compareKey } from "./schema-v2.policy.ts";

const maximumActions = 64;
const defaultTimeoutMs = 60_000;

/** Only the outer units contribute to the root ceiling. A nested unit never adds to its parent's allowance. */
function aggregateBudget(clusters: readonly ClusterSpec[] = []): { maxActions: number; timeoutMs: number } {
  if (!clusters.length) return { maxActions: maximumActions, timeoutMs: defaultTimeoutMs };
  const nested = new Set(clusters.flatMap((unit) => unit.children ?? []));
  let maxActions = 0;
  let timeoutMs = 0;
  for (const unit of clusters) {
    if (!nested.has(unit.name)) {
      maxActions += unit.budget.maxActions;
      timeoutMs += unit.budget.timeoutMs;
    }
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new Error("Invalid aggregate cluster deadline");
  return { maxActions: Math.min(maximumActions, maxActions), timeoutMs };
}

interface Membership {
  readonly caps?: readonly Capability[] | undefined;
  readonly clusters?: readonly ClusterSpec[] | undefined;
  readonly objective: { readonly contract?: Contract };
}

function owns(cap: Capability, action: string): boolean {
  if (cap.kind === "daemon-stream") return false;
  const names = cap.kind === "service" ? cap.actions : cap.endpoint.actions;
  if (!action.includes(".")) return names.includes(action);
  return (
    action.startsWith(cap.id + ".") &&
    (names.includes(action) || names.includes(action.slice(cap.id.length + 1)))
  );
}

function budgetOwners(plan: Membership, action: string, ruleId?: string): readonly ClusterSpec[] {
  if (!plan.clusters?.length) return [];
  const owners = new Set((plan.caps ?? []).filter((cap) => owns(cap, action)).map((cap) => cap.id));
  const explicit = plan.objective.contract?.effects[action]?.cap;
  if (explicit !== undefined) owners.add(explicit);
  const selected = plan.clusters.filter(
    (unit) =>
      unit.caps.some((cap) => owners.has(cap)) || (ruleId !== undefined && unit.ruleIds?.includes(ruleId)),
  );
  return selected.toSorted((a, b) => compareKey(a.name, b.name));
}
function clustersForAction(plan: ProgramPlan, action: string, ruleId?: string): readonly ClusterSpec[] {
  return budgetOwners(plan, action, ruleId);
}

export { aggregateBudget, budgetOwners, clustersForAction };
