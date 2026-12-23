import type { WorkflowNode, WorkflowPlan } from "@seatd/workflow/plan";
import { advance } from "./advance.machine.ts";
import { newRun } from "./graph.machine.ts";
import type { Graph } from "./graph.types.ts";

const STEP = { reads: [], requires: [], result: {} };
const WAIT: typeof STEP & { deadlineMs: number; attempts: number } = {
  ...STEP,
  deadlineMs: 100,
  attempts: 2,
};
const END = { ...STEP, kind: "end", edges: [] } as const;
const TEMPLATE = {
  adapter: "acp",
  argv: ["agent"],
  cwd: "/tmp",
  workspace: "isolated",
  interfaces: ["conversation@1"],
  actions: ["input"],
} as const;

function worker(target: string, session = "worker"): Extract<WorkflowNode, { kind: "agent" }> {
  return {
    ...WAIT,
    kind: "agent",
    session,
    prompt: "build",
    result: { value: "string" },
    edges: [{ outcome: "accepted", target }],
  };
}

function planOf(nodes: Record<string, WorkflowNode>): WorkflowPlan {
  return {
    version: 1,
    name: "fixture",
    start: "work",
    sessions: { worker: TEMPLATE, peer: TEMPLATE },
    cases: [],
    nodes: { ...nodes, done: END },
  };
}

function running(id: string, plan: WorkflowPlan = planOf({ work: worker("done") })): Graph {
  const run = newRun(plan, { id, at: 0 });
  advance(run, 0);
  return run;
}

export { END, planOf, running, STEP, WAIT, worker };
