import type { FleetTask } from "@seatd/protocol/fleet";
import { err, ok, type Result } from "#kernel/result.ts";
import { isClaimed, scheduleClaim } from "./task.machine.ts";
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

function isFailedPrerequisite(task: FleetTask): boolean {
  return task.state === "failed" || task.state === "cancelled";
}

// Look up the latest attempt, including an archived failure. A retry replaces that outcome.
function failedCountOf(store: TaskStore, task: FleetTask): number | undefined {
  let count = 0;
  for (const id of task.pendingOn ?? []) {
    const prerequisite = store.get(id);
    if (prerequisite === undefined) {
      return undefined;
    }
    if (isFailedPrerequisite(prerequisite.task)) {
      count += 1;
    }
  }
  return count;
}

function release(task: FleetTask, verified: FleetTask): FleetTask {
  const { pendingOn = [], ...base } = task;
  const claim = scheduleClaim(pendingOn.filter((id) => id !== verified.id));
  let { updatedAt } = task;
  if (claim.state === "assigned") {
    updatedAt = Math.max(updatedAt, verified.updatedAt);
  }
  return { ...base, ...claim, updatedAt };
}

// In the same transaction as the prerequisite. Failure and recovery change only the
// dependent's visible failure count. Verification alone releases the reservation.
function updateDependents(store: TaskStore, previous: FleetTask, next: FleetTask): void {
  if (next.state !== "verified" && isFailedPrerequisite(previous) === isFailedPrerequisite(next)) {
    return;
  }
  for (const task of store.list()) {
    if (task.state === "pending" && task.pendingOn?.includes(next.id) === true) {
      const record = store.get(task.id, task.attempt);
      if (record === undefined) {
        throw new Error("missing pending fleet attempt");
      }
      let dependent = task;
      if (next.state === "verified") {
        dependent = release(task, next);
      }
      store.save(dependent, "claimed", { revision: record.revision + 1 });
    }
  }
}

/** Saves an attempt people still see: one that holds its seat keeps the claim. */
function saveVisible(store: TaskStore, task: FleetTask, revision: number): void {
  if (isClaimed(task.state)) {
    store.save(task, "claimed", { revision });
  } else {
    store.save(task, "visible", { revision });
  }
}

export { failedCountOf, saveVisible, schedule, updateDependents };
