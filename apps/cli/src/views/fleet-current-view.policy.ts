import type { FleetCurrentWork } from "@seatd/protocol/fleet-current";

/**
 * A seat's own assignment as a person reads it: the task and attempt it names its commands by, the state, the two
 * short labels, and a word for each count that matters. `seatId` is a pin for programs and is not shown.
 */
export function fleetCurrentLines(work: FleetCurrentWork): readonly string[] {
  const lines = [
    `${work.id}#${work.attempt} ${work.state} (revision ${work.revision})`,
    `  goal: ${work.goal}`,
    `  criteria: ${work.criteria}`,
  ];
  if (work.pendingCount > 0) {
    let waiting = `  waiting on ${work.pendingCount} unverified prerequisite(s)`;
    if (work.failedCount > 0) {
      waiting += `; ${work.failedCount} failed or cancelled`;
    }
    lines.push(waiting);
  }
  if (work.budgetExhausted) {
    lines.push("  token budget used up: work, retry and dispatch wait for a manager to approve more");
  }
  return lines;
}
