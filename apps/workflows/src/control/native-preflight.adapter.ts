import type { CheckObjective } from "@seatd/program/reactions";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { readVariable } from "@seatd/protocol/variable-names";

/** Preflight a complete verified capability set before any member acquires its workspace. */
export function requireExecutables(objective: CheckObjective): void {
  const targetPath = readVariable(Bun.env, SEATD_VARIABLE.seatPath);
  if (!targetPath.ok) {
    throw new Error("Conflicting terminal search paths");
  }
  const search = targetPath.value?.value ?? Bun.env.PATH;
  const endpoints = (objective.caps ?? []).flatMap((cap) =>
    cap.kind !== "daemon-stream" && cap.endpoint ? [cap.endpoint] : [],
  );
  if (objective.endpoint) {
    endpoints.push(objective.endpoint);
  }
  for (const { template } of endpoints) {
    const [name] = template.argv;
    if (template.io && name && !Bun.which(name, { cwd: template.cwd, ...(search && { PATH: search }) })) {
      throw new Error(`Missing executable ${name} for ${template.id}; install it or supply its path`);
    }
  }
}
