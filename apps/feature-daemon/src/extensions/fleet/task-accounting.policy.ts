const BUDGET_EXHAUSTED = "task budget exhausted; approve a larger budget first";

interface Usage {
  readonly tokens?: number;
  readonly costUsd?: number;
  readonly humanWaitMs?: number;
}

interface Timed {
  readonly state: string;
  readonly updatedAt: number;
  readonly workingMs: number;
  readonly blockedMs: number;
}

// updatedAt marks the beginning of the current state, not the latest usage sample or snapshot.
function elapsed<T extends Timed>(task: T, now: number): T {
  const duration = Math.max(0, now - task.updatedAt);
  if (task.state === "working") {
    return { ...task, workingMs: task.workingMs + duration };
  }
  if (task.state === "blocked") {
    return { ...task, blockedMs: task.blockedMs + duration };
  }
  return task;
}

function credit<T extends Usage>(task: T, { tokens, costUsd, humanWaitMs }: Usage): T {
  return {
    ...task,
    ...(tokens !== undefined && { tokens: (task.tokens ?? 0) + tokens }),
    ...(costUsd !== undefined && { costUsd: (task.costUsd ?? 0) + costUsd }),
    ...(humanWaitMs !== undefined && { humanWaitMs: (task.humanWaitMs ?? 0) + humanWaitMs }),
  };
}

export type { Usage };
export { BUDGET_EXHAUSTED, credit, elapsed };
