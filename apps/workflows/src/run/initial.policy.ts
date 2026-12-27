import { initialMonitors } from "@seatd/program/monitor";
import { verifyHistoricalPrefix, verifyReactions } from "@seatd/program/reactions";
import { idleWindow } from "./program-status.policy.ts";
import type { Admission, Cut, KeyedScopeState } from "./reactions.types.ts";
import { verifyServices, verifyTicket } from "./service-ticket.policy.ts";

function positive(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function initialScopes(plan: Admission["plan"]): Record<string, KeyedScopeState> | undefined {
  const keyedEntries = (plan.scopes ?? []).filter((entry) => entry.kind === "keyed");
  if (keyedEntries.length > 0) {
    return Object.fromEntries(keyedEntries.map((entry) => [entry.id, { epoch: 0, supersededKeys: [] }]));
  }
  return undefined;
}

function initial(admission: Admission, at: number): Cut {
  verifyReactions(admission.plan, admission.objective);
  return startingCut(admission, at);
}

function historicalStart(admission: Admission, at: number): Cut {
  verifyHistoricalPrefix(admission.plan, admission.objective);
  const { clusterStartedAt: _started, ...original } = startingCut(admission, at);
  return original;
}

function startingCut(admission: Admission, at: number): Cut {
  const { binding, objective, plan, principal, launchKey, input, version } = admission;
  verifyTicket(admission);
  verifyServices(admission);
  const deadline = at + objective.timeoutMs;
  const names = [principal, launchKey, binding.launch, binding.child, binding.realm.id, binding.realm.run];
  if (
    !(
      names.every((name) => typeof name === "string" && name.length > 0 && !name.includes("\0")) &&
      [version, binding.generation, binding.realm.revision, deadline].every(positive) &&
      Number.isSafeInteger(at)
    ) ||
    at < 0 ||
    typeof input !== "string"
  ) {
    throw new Error("Invalid check admission");
  }
  const { requires } = plan.objective;
  let monitors: Cut["monitors"];
  if (plan.specs?.length) {
    monitors = initialMonitors(plan.specs);
  }
  const keyedScopes = initialScopes(plan);
  const base: Cut = {
    ...(objective.mode !== undefined && { mode: objective.mode }),
    ...(plan.clusters?.length && { clusterStartedAt: at }),
    phase: "pending",
    event: "program.started",
    cause: 0,
    deadline,
    ...(plan.initial && { values: plan.initial }),
    ...(monitors !== undefined && { monitors }),
    ...(keyedScopes !== undefined && { keyedScopes }),
    remaining:
      (plan.objective.contract?.limit ?? plan.objective.criterion?.limit ?? 1) +
      (plan.objective.duties?.length ?? 0),
    state: {},
  };
  if (requires?.length) {
    return idleWindow({
      ...base,
      phase: "waiting",
      frontier: { ports: requires, mailbox: [], consumed: [] },
    });
  }
  return base;
}

function replayStart(history: {
  admission: Admission;
  started: number;
  clusterThrough?: number;
  entries: readonly unknown[];
}): Cut {
  const { admission, started, clusterThrough } = history;
  if (
    history.clusterThrough !== undefined &&
    (!Number.isSafeInteger(history.clusterThrough) ||
      history.clusterThrough < 0 ||
      history.clusterThrough > history.entries.length)
  ) {
    throw new Error("Invalid historical cluster prefix");
  }

  if (clusterThrough === undefined) {
    return initial(admission, started);
  }
  return historicalStart(admission, started);
}

export { initial, positive, replayStart };
