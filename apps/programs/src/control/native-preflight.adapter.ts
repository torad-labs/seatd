import {
  type CheckObjective,
  checkWorkspaceWaits,
  declaredPolicies,
  type PolicyRunner,
} from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readVariable } from "@seatd/protocol/variable-names";

import { canonicalWorkspacePath } from "../adapters/host-files/confined-path.adapter.ts";

const PATH_KEY = "PATH";

function policyJsonlRunners(
  objective: CheckObjective,
): { readonly rule: string; readonly runner: Extract<PolicyRunner, { readonly kind: "jsonl" }> }[] {
  const collected: {
    readonly rule: string;
    readonly runner: Extract<PolicyRunner, { readonly kind: "jsonl" }>;
  }[] = [];
  for (const policy of declaredPolicies(objective)) {
    if (policy.runner?.kind === "jsonl") {
      collected.push({ rule: policy.rule, runner: policy.runner });
    }
    for (const override of policy.overrides ?? []) {
      if (override.runner?.kind === "jsonl") {
        collected.push({ rule: policy.rule, runner: override.runner });
      }
    }
  }
  return collected;
}

/** Preflight a complete verified capability set before any member acquires its workspace. */
export function requireExecutables(objective: CheckObjective): void {
  checkWorkspaceWaits(objective, canonicalWorkspacePath);
  const targetPath = readVariable(Bun.env, SEATD_VARIABLE.seatPath);
  if (!targetPath.ok) {
    throw new Error("Conflicting terminal search paths");
  }
  const search = targetPath.value?.value ?? Bun.env.PATH;
  const endpoints = (objective.caps ?? []).flatMap((cap) => {
    if (cap.kind !== "daemon-stream" && cap.endpoint) {
      return [cap.endpoint];
    }
    return [];
  });
  if (objective.endpoint) {
    endpoints.push(objective.endpoint);
  }
  for (const { template } of endpoints) {
    const [name] = template.argv;
    const options = { cwd: template.cwd, ...(search && { [PATH_KEY]: search }) };
    if (template.io && name && !Bun.which(name, options)) {
      throw new Error(`Missing executable ${name} for ${template.id}; install it or supply its path`);
    }
  }
  for (const { rule, runner } of policyJsonlRunners(objective)) {
    const [name] = runner.cmd;
    const options = { cwd: runner.cwd ?? process.cwd(), ...(search && { [PATH_KEY]: search }) };
    if (name && !Bun.which(name, options)) {
      throw new Error(`Missing executable ${name} for policy ${rule}; install it or supply its path`);
    }
  }
}
