import { compileReactions, type Subscription } from "@seatd/workflow/reactions";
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

export { admission, binding, objective, plan, rules, run };
