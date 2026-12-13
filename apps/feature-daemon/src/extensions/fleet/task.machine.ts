type TaskState =
  | "pending"
  | "assigned"
  | "working"
  | "blocked"
  | "reported"
  | "verified"
  | "failed"
  | "cancelled";
type TaskAction = "work" | "block" | "report" | "verify" | "fail" | "cancel" | "retry" | "archive";

// An explicit report releases the worker, not the reviewer. It can only be retried after review
// fails or the manager cancels it. An unfinished claim can be replaced when its generation is lost.
const claimed = {
  work: "working",
  block: "blocked",
  report: "reported",
  fail: "failed",
  cancel: "cancelled",
  retry: "assigned",
} as const;
const transitions: Record<TaskState, Partial<Record<TaskAction, TaskState>>> = {
  pending: { fail: "failed", cancel: "cancelled", retry: "pending" },
  assigned: claimed,
  working: claimed,
  blocked: claimed,
  reported: { report: "reported", verify: "verified", fail: "failed", cancel: "cancelled" },
  verified: { verify: "verified", archive: "verified" },
  failed: { fail: "failed", retry: "assigned", archive: "failed" },
  cancelled: { cancel: "cancelled", retry: "assigned", archive: "cancelled" },
};

// New and replacement claims both wait for the remaining prerequisites, even if the
// previous attempt was cancelled while waiting. Only verification removes a prerequisite.
type Claim = { state: "pending"; pendingOn: readonly string[] } | { state: "assigned" };

export type { TaskAction, TaskState };
export function scheduleClaim(pendingOn: readonly string[]): Claim {
  if (pendingOn.length === 0) {
    return { state: "assigned" };
  }
  return { state: "pending", pendingOn };
}

export function nextTaskState(state: TaskState, action: TaskAction): TaskState | undefined {
  return transitions[state][action];
}

export function isClaimed(state: TaskState): boolean {
  return state === "pending" || state === "assigned" || state === "working" || state === "blocked";
}
