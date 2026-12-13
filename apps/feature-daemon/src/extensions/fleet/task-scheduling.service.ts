import type { FleetTask } from "@seatd/protocol/fleet";
import { err, ok, type Result } from "#kernel/result.ts";
import { scheduleClaim } from "./task.machine.ts";
import type { TaskStore } from "./task-store.port.ts";

// Only existing IDs may be prerequisites. They outlive their claims and cannot be reused,
// so new assignments cannot form a cycle and verification survives archival.
function schedule(
  store: TaskStore,
  dependsOn: readonly string[],
): Result<ReturnType<typeof scheduleClaim>, string> {
  const pendingOn: string[] = [];
  for (const id of dependsOn) {
    const prerequisite = store.get(id);
    if (prerequisite === undefined) {
      return err(`unknown dependency: ${id}`);
    }
    if (prerequisite.task.state !== "verified") {
      pendingOn.push(id);
    }
  }
  return ok(scheduleClaim(pendingOn));
}

// Run in the verifier's transaction. The visible set is bounded; no second dependency
// index, startup reconciliation or work on the snapshot path is needed.
function releaseDependents(store: TaskStore, verified: FleetTask): void {
  for (const task of store.list()) {
    if (task.state === "pending" && task.pendingOn?.includes(verified.id) === true) {
      const { pendingOn, ...base } = task;
      const claim = scheduleClaim(pendingOn.filter((id) => id !== verified.id));
      let { updatedAt } = task;
      if (claim.state === "assigned") {
        updatedAt = Math.max(updatedAt, verified.updatedAt);
      }
      store.save({ ...base, ...claim, updatedAt }, "claimed");
    }
  }
}

export { releaseDependents, schedule };
