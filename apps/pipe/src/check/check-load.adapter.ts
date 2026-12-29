import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import { type AgentChecks, readAgentChecks } from "./check-data.policy.ts";
import type { AgentCheck } from "./check-data.types.ts";
import builtInChecks from "./check-defaults.json" with { type: "json" };

/*
 * The agent checks as a run sees them: the built-in data (`check-defaults.json`) laid under the seatd root's
 * `harness-profiles.json`, read afresh each time, so an edit to the file needs no reload.
 */

/** Where the seatd root keeps the profiles file the checks' overrides are read from. */
function profilesFileIn(root: string): string {
  return pathInRoot(root, ROOT_FILE.harnessProfiles);
}

/** The checks, and the problems of the profiles file and the check data, said once each. */
function loadChecks(root: string): AgentChecks {
  const text = readTextSync(profilesFileIn(root));
  let profiles: unknown = [];
  const problems: string[] = [];
  if (text !== undefined) {
    try {
      profiles = JSON.parse(text);
    } catch (error: unknown) {
      problems.push(`${profilesFileIn(root)} is not JSON, so its overrides are not used: ${String(error)}`);
    }
  }
  const read = readAgentChecks({ builtIn: builtInChecks, profiles });
  return { checks: read.checks, problems: [...problems, ...read.problems] };
}

/** The checks a target names, by harness id or by agent name; every check when it names none. */
function selectedChecks(checks: AgentChecks, target: string | undefined): readonly AgentCheck[] {
  return Object.values(checks.checks).filter(
    (check) => target === undefined || check.harness === target || check.agent === target,
  );
}

export { loadChecks, profilesFileIn, selectedChecks };
