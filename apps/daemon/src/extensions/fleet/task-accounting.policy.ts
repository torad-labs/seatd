const BUDGET_EXHAUSTED = "task budget exhausted; approve a larger budget first";

interface Usage {
  readonly tokens?: number;
  readonly costUsd?: number;
  readonly humanWaitMs?: number;
  readonly contextTokens?: number;
  readonly meteredMs?: number;
  readonly provenances?: readonly string[];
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

// Keep snapshot replies bounded even when a driver has many labels. The measurement ledger retains each origin.
const DISPLAY_SOURCES = 8;
function credit<T extends Usage>(task: T, usage: Usage): T {
  const { tokens, costUsd, humanWaitMs, contextTokens, meteredMs, provenances } = usage;
  return {
    ...task,
    ...(tokens !== undefined && { tokens: (task.tokens ?? 0) + tokens }),
    ...(costUsd !== undefined && { costUsd: (task.costUsd ?? 0) + costUsd }),
    ...(humanWaitMs !== undefined && { humanWaitMs: (task.humanWaitMs ?? 0) + humanWaitMs }),
    ...(contextTokens !== undefined && { contextTokens }),
    ...(meteredMs !== undefined && { meteredMs: (task.meteredMs ?? 0) + meteredMs }),
    ...(provenances !== undefined && {
      provenances: [...new Set([...(task.provenances ?? []), ...provenances])].slice(0, DISPLAY_SOURCES),
    }),
  };
}

export function isBudgetExhausted(task: Usage & { readonly budgetTokens?: number }): boolean {
  return task.budgetTokens !== undefined && (task.tokens ?? 0) >= task.budgetTokens;
}

export type { Usage };
export { BUDGET_EXHAUSTED, credit, elapsed };
