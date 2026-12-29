import {
  compileReactions,
  type EndpointTemplate,
  type ProgramPlan,
  type Subscription,
} from "@seatd/program/reactions";
import type { Admission } from "../run/reactions.policy.ts";

const rules: Subscription[] = [
  { id: "open", when: "program.started", intent: "inspect" },
  { id: "accept", when: "check.passed", intent: "success" },
  { id: "reject", when: "check.failed", intent: "failure" },
  { id: "resolve", when: "check.unknown", intent: "uncertain" },
  { id: "timeout", when: "check.expired", intent: "expired" },
];
const objective = { action: "inspect", timeoutMs: 100 };
const plan = compileReactions("inspection", rules, { objective });

function workerPlan(workspace: EndpointTemplate["workspace"], cwd = "/tmp", cleanupMs = 5000): ProgramPlan {
  return compileReactions("inspection", rules, {
    objective: {
      ...objective,
      endpoint: {
        template: { id: "worker", adapter: "test", argv: ["worker"], cwd, workspace },
        catalog: { adapter: "test", revision: "v1" },
        actions: ["inspect"],
        cleanupMs,
      },
    },
  });
}

const run = "batch";
const binding: Admission["binding"] = {
  launch: "worker",
  child: "process",
  generation: 3,
  realm: { run, id: "local", revision: 2 },
};
const admission: Admission = {
  principal: "owner",
  launchKey: "job",
  binding,
  input: "sample",
  version: 1,
  plan,
  objective,
};

export { admission, binding, objective, plan, rules, run, workerPlan };
