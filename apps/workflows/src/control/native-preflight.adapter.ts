import { type CheckObjective, checkWorkspaceWaits } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readVariable } from "@seatd/protocol/variable-names";

import { canonicalWorkspacePath } from "../adapters/host-files/confined-path.adapter.ts";

const PATH_KEY = "PATH";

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
}
