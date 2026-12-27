import type { CleanupStatus, IsolationState } from "#kernel/isolation.ts";

// Recovery is a one-way door: it may finish retiring a resource but never launch it.
const NEXT: Readonly<Record<IsolationState, readonly IsolationState[]>> = {
  reserved: ["provisioning", "failed", "reconciling", "quarantined"],
  provisioning: ["owned", "failed", "retiring", "reconciling", "quarantined"],
  owned: ["active", "retiring", "reconciling", "quarantined"],
  active: ["retiring", "reconciling", "quarantined"],
  retiring: ["reclaimed", "quarantined", "reconciling"],
  reconciling: ["retiring", "quarantined"],
  failed: ["reconciling", "quarantined"],
  quarantined: ["reconciling"],
  reclaimed: [],
};
const CLEANUP: Readonly<Record<IsolationState, CleanupStatus>> = {
  reserved: "pending",
  provisioning: "pending",
  owned: "pending",
  active: "active",
  retiring: "pending",
  reconciling: "pending",
  failed: "failed",
  quarantined: "quarantined",
  reclaimed: "reclaimed",
};
export function transitionResource(from: IsolationState, to: IsolationState): CleanupStatus {
  if (!NEXT[from].includes(to)) {
    throw new Error(`invalid resource transition: ${from} to ${to}`);
  }
  return CLEANUP[to];
}
