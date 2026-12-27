import { clustersForAction } from "@seatd/program/reactions";
import { cancelAllAwakeables, drainFinalizers } from "./finalizer.policy.ts";
import type { RequestCut } from "./proposal-issue.policy.ts";
import type { Admission, Cut, Entry } from "./reactions.types.ts";

// Clamp only the current outbox. Its successor can belong to another cluster.
function restoreWindow(cut: Cut): Cut {
  if (cut.runDeadline === undefined) {
    return cut;
  }
  const { runDeadline, ...rest } = cut;
  return { ...rest, deadline: runDeadline };
}

function exhausted(admission: Admission, cut: Cut, priorFinalizers: Cut["finalizers"]): Cut {
  const { request: _request, ...rest } = restoreWindow(cut);
  // This acquisition never reached the outbox. Only earlier owners need cleanup.
  const finalizers = drainFinalizers(priorFinalizers ?? cut.finalizers);
  const awakeables = cancelAllAwakeables(cut.awakeables);
  return {
    ...rest,
    ...(finalizers && { finalizers }),
    ...(awakeables && { awakeables }),
    remaining: cut.remaining + 1,
    disposition: "exhausted",
    phase: "closed",
    owner: admission.principal,
  };
}

function actionsUsed(counts: Readonly<Record<string, number>>, name: string): number {
  if (!Object.hasOwn(counts, name)) {
    return 0;
  }
  return counts[name] ?? 0;
}

function budgeted(admission: Admission, proposal: RequestCut, step: Omit<Entry, "cut">): Cut {
  const { priorFinalizers, ...cut } = proposal;
  if (cut.phase !== "committed" && cut.phase !== "sent") {
    return restoreWindow(cut);
  }
  if (
    cut.phase !== "committed" ||
    cut.cause !== step.seq ||
    !cut.request ||
    cut.clusterStartedAt === undefined
  ) {
    return cut;
  }
  const next = restoreWindow(cut);
  if (cut.finish !== undefined) {
    // Settlement owns a separate root reservation, not a controller action.
    return next;
  }
  const groups = clustersForAction(admission.plan, cut.request.action, cut.rule);
  if (groups.length === 0) {
    return next;
  }
  const clusterActions = { ...next.clusterActions };
  let { deadline } = next;
  for (const { name, budget } of groups) {
    const used = actionsUsed(clusterActions, name);
    deadline = Math.min(deadline, cut.clusterStartedAt + budget.timeoutMs);
    if (used >= budget.maxActions || step.at >= deadline) {
      return exhausted(admission, next, priorFinalizers);
    }
    clusterActions[name] = used + 1;
  }
  return { ...next, clusterActions, runDeadline: next.deadline, deadline };
}

// A pre-budget journal keeps its original prefix byte-for-byte. On the first
// new transition, reconstruct usage from actual committed outboxes, not sends.
function resumeBudget(admission: Admission, cut: Cut, started: number, entries: readonly Entry[]): Cut {
  const clusterActions: Record<string, number> = {};
  for (const entry of entries) {
    const prior = entry.cut;
    if (
      prior.phase === "committed" &&
      prior.finish === undefined &&
      prior.cause === entry.seq &&
      prior.request
    ) {
      for (const { name } of clustersForAction(admission.plan, prior.request.action, prior.rule)) {
        clusterActions[name] = actionsUsed(clusterActions, name) + 1;
      }
    }
  }
  const restored = { ...cut, clusterStartedAt: started, clusterActions };
  if (!(cut.request && (cut.phase === "sent" || cut.phase === "committed"))) {
    return restored;
  }
  if (cut.finish !== undefined) {
    // Settlement owns a separate root reservation, not a controller action.
    return restored;
  }
  const groups = clustersForAction(admission.plan, cut.request.action, cut.rule);
  const deadline = Math.min(cut.deadline, ...groups.map((group) => started + group.budget.timeoutMs));
  return { ...restored, runDeadline: cut.deadline, deadline };
}

export { budgeted, resumeBudget };
