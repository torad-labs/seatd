import type { FleetRequest, FleetTask } from "@seatd/protocol/fleet";
import { matchesFleetArtifact } from "@seatd/protocol/fleet-fields";
import type { SeatName } from "#kernel/seat-name.ts";
import { type Evidence, ownerOf } from "./fleet-recovery.service.ts";
import type { FleetSignalsSink } from "./fleet-signals.port.ts";
import type { Mutation } from "./task.service.ts";
import type { StoredTask } from "./task-store.port.ts";

interface Deps extends Evidence {
  readonly signals?: FleetSignalsSink;
}

function hasChanged(task: FleetTask | undefined, next: FleetTask): boolean {
  return (
    task?.state !== next.state ||
    task.attempt !== next.attempt ||
    task.budgetTokens !== next.budgetTokens ||
    task.check?.digest !== next.check?.digest
  );
}

function noteBudget(deps: Deps, task: FleetTask, seat: SeatName | undefined): void {
  const { budgetTokens, tokens = 0 } = task;
  if (seat !== undefined && budgetTokens !== undefined && tokens >= budgetTokens) {
    deps.signals?.onFleetOutcome(seat, {
      kind: "budget_exceeded",
      tokens,
      budgetTokens,
      budgetKey: `${task.id}:${task.attempt}:${budgetTokens}`,
    });
  }
}

function noteChange(deps: Deps, next: FleetTask, request: Mutation): void {
  const { signals } = deps;
  const owner = ownerOf(deps, next);
  if (signals === undefined || owner === undefined) {
    return;
  }
  const { seat } = owner;
  switch (request.action) {
    case "verify":
      signals.onFleetOutcome(seat, {
        kind: "verifier",
        result: "pass",
        ...(request.check !== undefined && {
          checkExitCode: 0,
          checkCommit: request.check.commit.toLowerCase(),
          checkDigest: request.check.digest.toLowerCase(),
        }),
      });
      return;
    case "fail":
      signals.onFleetOutcome(seat, { kind: "verifier", result: "fail" });
      return;
    case "block":
      signals.onFleetOutcome(seat, { kind: "intervention" });
      return;
    case "report":
      signals.onFleetOutcome(seat, { kind: "completion" });
      return;
    case "retry":
      signals.onFleetOutcome(seat, { kind: "retry", attempt: next.attempt });
      return;
    default:
      return;
  }
}

function noteFailedCheck(
  deps: Deps,
  record: StoredTask,
  request: Extract<FleetRequest, { action: "check-failed" }>,
): boolean {
  const { task } = record;
  const { commit, digest, exitCode } = request;
  if (
    record.isArchived ||
    (task.state !== "reported" && task.state !== "verified") ||
    !matchesFleetArtifact({ commit, digest }, task.artifact)
  ) {
    return false;
  }
  const owner = ownerOf(deps, task);
  if (owner !== undefined) {
    const checkCommit = commit.toLowerCase();
    const checkDigest = digest.toLowerCase();
    deps.signals?.onFleetOutcome(owner.seat, {
      kind: "verifier",
      result: "fail",
      checkExitCode: exitCode,
      checkCommit,
      checkDigest,
      checkKey: `${task.id}:${task.attempt}:${checkCommit}:${checkDigest}:${exitCode}`,
    });
  }
  return true;
}

export { hasChanged, noteBudget, noteChange, noteFailedCheck };
