// seatd WorkflowPlan v1. Each case is owned by the host adapter. There are
// deliberately no session templates, activity programs or escalation pools:
// the dispatcher's already supervised seats and Git are the only actuators.
export type Stage = "build" | "review" | "publish" | "check" | "land";
export type Fact = { node: Stage; output: Record<string, unknown> };

const empty = { requires: [], reads: [], result: {}, edges: [] };
const checked = { commitSha: "string", baseSha: "string", treeSha: "string", checkId: "string" };

function stage(name: Stage, reads: Stage[], result: Record<string, string>, target: string) {
  return {
    ...empty, kind: "decide", pool: [], attempts: 1, deadlineMs: 24 * 60 * 60 * 1000,
    reads: reads.map(node => ({ node, field: "$" })), result,
    // The single permitted outcome identifies the pending host action in show.
    outcomes: [name], edges: [{ outcome: name, target }],
  };
}

function branch(node: Stage, field: string, target: string) {
  return {
    ...empty, kind: "branch", reads: [{ node, field }], equals: true, isNegated: false,
    edges: [{ outcome: "yes", target }, { outcome: "no", target: "rejected" }],
  };
}

export function campaignPlan(mode: "branch" | "pr") {
  const pr = mode === "pr";
  const beforeCheck: Stage[] = pr ? ["build", "review", "publish"] : ["build", "review"];
  return {
    version: 1, name: "campaign-" + mode, start: "build", sessions: {}, cases: [],
    nodes: {
      build: stage("build", [], { ...checked, builder: "string", card: "string" }, "review"),
      review: stage("review", ["build"], { approved: "boolean", reviewer: "string", treeSha: "string" }, "approved"),
      approved: branch("review", "approved", pr ? "publish" : "check"),
      ...(pr && { publish: stage("publish", ["build", "review"], { pr: "string", branch: "string", headSha: "string" }, "check") }),
      check: stage("check", beforeCheck, { ...checked, passed: "boolean" }, "passed"),
      passed: branch("check", "passed", "land"),
      land: stage("land", [...beforeCheck, "check"], { ...checked, delivery: "string" }, "done"),
      done: { ...empty, kind: "end" },
      rejected: { ...empty, kind: "abort", reason: "Campaign review or verification rejected" },
    },
  };
}

export type CampaignPlan = ReturnType<typeof campaignPlan>;
