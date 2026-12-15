import type { JsonObject } from "@seatd/protocol/json-value.types";
import { isExitSignal, TASK_KEYS } from "@seatd/protocol/task-signals";
import type { ExitedSeatFacts } from "#features/seats/seat.service.ts";
import type { StatusReading } from "#features/status/status-readings.port.ts";

type Outcome =
  | { readonly kind: "completion" | "intervention" }
  | { readonly kind: "retry"; readonly attempt: number }
  | {
      readonly kind: "verifier";
      readonly result: "pass" | "fail";
      readonly checkExitCode?: number;
      readonly checkCommit?: string;
      readonly checkDigest?: string;
    }
  | {
      readonly kind: "budget_exceeded";
      readonly tokens: number;
      readonly budgetTokens: number;
      readonly budgetKey: string;
    };

interface Observations {
  lastActivityAt: number;
  quietSince: number | undefined;
  hasEmittedStall: boolean;
  isActivityWaiting: boolean;
  isApprovalWaiting: boolean;
  isQuestionWaiting: boolean;
  isCompleted: boolean;
  readonly budgetExceededKeys: Set<string>;
}

function observationsAt(enabledAt: number): Observations {
  return {
    lastActivityAt: enabledAt,
    quietSince: undefined,
    hasEmittedStall: false,
    isActivityWaiting: false,
    isApprovalWaiting: false,
    isQuestionWaiting: false,
    isCompleted: false,
    budgetExceededKeys: new Set(),
  };
}

function waiting(kind: "approval" | "question" | "waiting"): JsonObject {
  return { kind: "permission_wait", provenance: "observed", [TASK_KEYS.waitKind]: kind };
}

function activity(
  task: Observations,
  reading: Pick<StatusReading, "state" | "at">,
  { stallThresholdMs }: { readonly stallThresholdMs: number },
): JsonObject | undefined {
  // The watermark starts at enable, so a delayed sample cannot start or reset this run's timers.
  if (reading.at < task.lastActivityAt) {
    return undefined;
  }
  task.lastActivityAt = reading.at;
  const wasWaiting = task.isActivityWaiting;
  task.isActivityWaiting = reading.state === "waiting";
  if (task.isActivityWaiting && !wasWaiting) {
    return waiting("waiting");
  }
  if (reading.state === "working") {
    task.quietSince = undefined;
    task.hasEmittedStall = false;
  }
  if (reading.state === "idle") {
    task.quietSince ??= reading.at;
    const idleMs = reading.at - task.quietSince;
    if (!task.hasEmittedStall && idleMs >= stallThresholdMs) {
      task.hasEmittedStall = true;
      return { kind: "stall_detected", provenance: "observed", [TASK_KEYS.idleMs]: idleMs };
    }
  }
  return undefined;
}

function prompts(
  task: Observations,
  counts: { readonly approvals: number; readonly questions: number },
): JsonObject[] {
  const changes: JsonObject[] = [];
  if (counts.approvals > 0 && !task.isApprovalWaiting) {
    changes.push(waiting("approval"));
  }
  if (counts.questions > 0 && !task.isQuestionWaiting) {
    changes.push(waiting("question"));
  }
  task.isApprovalWaiting = counts.approvals > 0;
  task.isQuestionWaiting = counts.questions > 0;
  return changes;
}

// Keep the deduplication index bounded even for a run that outlives many ledger tasks and raises.
const MAX_BUDGET_KEYS = 64;

function fleetOutcome(task: Observations, outcome: Outcome): JsonObject | undefined {
  const { kind } = outcome;
  switch (kind) {
    case "verifier":
      return {
        kind,
        provenance: "reported",
        result: outcome.result,
        ...(outcome.checkExitCode !== undefined && { [TASK_KEYS.checkExitCode]: outcome.checkExitCode }),
        ...(outcome.checkCommit !== undefined && { [TASK_KEYS.checkCommit]: outcome.checkCommit }),
        ...(outcome.checkDigest !== undefined && { [TASK_KEYS.checkDigest]: outcome.checkDigest }),
      };
    case "intervention":
      return { kind, provenance: "reported" };
    case "completion":
      if (task.isCompleted) {
        return undefined;
      }
      task.isCompleted = true;
      return { kind, provenance: "reported" };
    case "retry":
      task.isCompleted = false;
      return { kind, provenance: "observed", attempt: outcome.attempt };
    case "budget_exceeded": {
      const keys = task.budgetExceededKeys;
      if (keys.has(outcome.budgetKey)) {
        return undefined;
      }
      if (keys.size >= MAX_BUDGET_KEYS) {
        const oldest = keys.values().next();
        if (oldest.done !== true) {
          keys.delete(oldest.value);
        }
      }
      keys.add(outcome.budgetKey);
      return {
        kind,
        provenance: "observed",
        tokens: outcome.tokens,
        [TASK_KEYS.budgetTokens]: outcome.budgetTokens,
      };
    }
    default:
      return undefined;
  }
}

function exitStatus(facts: ExitedSeatFacts | undefined): JsonObject | undefined {
  if (facts === undefined || facts.endReason === "killed") {
    return undefined;
  }
  const { exit, endReason } = facts;
  const status = { kind: "exit_status", provenance: "observed" };
  if (exit?.code !== undefined && exit.code > 0 && Number.isSafeInteger(exit.code)) {
    return { ...status, termination: "nonzero", [TASK_KEYS.exitCode]: exit.code };
  }
  if (endReason === "signaled" || exit?.signal !== undefined) {
    return {
      ...status,
      termination: "signaled",
      ...(isExitSignal(exit?.signal) && { [TASK_KEYS.exitSignal]: exit.signal }),
    };
  }
  if (endReason === "faultTruncated") {
    return { ...status, termination: "fault" };
  }
}

export { activity, exitStatus, fleetOutcome, observationsAt, prompts };
