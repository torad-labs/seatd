import type { WorkflowPlan } from "@seatd/workflow/plan";
import { planOf, running, worker } from "./_fixtures.ts";
import { fail, fence } from "./advance.machine.ts";
import type { Effect, Graph } from "./graph.types.ts";

/* A step whose session died, and the resolver that was given it. */

const RESOLVER = { pool: ["peer", "worker"], attempts: 3, deadlineMs: 40 };
const PLAN: WorkflowPlan = { ...planOf({ work: worker("done") }), resolver: RESOLVER };

function sent(run: Graph): Effect {
  const effect = fence(run, run.effects.at(-1)?.id ?? "");
  effect.state = "actuated";
  effect.fleetAttempt = 1;
  return effect;
}

function died(run: Graph, effect: Effect): void {
  fail(run, effect, { at: 1, reason: "capture ended", isUncertain: true });
}

function resolving(plan = PLAN): { run: Graph; resolver: Effect } {
  const run = running("reply", plan);
  const first = sent(run);
  died(run, first);
  first.cleanup = "settled";
  return { run, resolver: sent(run) };
}

export { died, PLAN, RESOLVER, resolving, sent };
