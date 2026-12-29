import { type ConfinementLaunchSpec, isPathWithin } from "./confinement.port.ts";
import { BROKER_FD_VARIABLE } from "./scope-variables.ts";

/* What a launch into either platform's sandbox is made of before the sandbox itself: paths, environment, quoting. */

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function assertDisjoint(
  { path, label }: { readonly path: string; readonly label: string },
  denied: Iterable<string>,
): void {
  for (const blocked of denied) {
    if (isPathWithin(path, blocked) || isPathWithin(blocked, path)) {
      throw new Error(`confinement_invalid_spec: resolved ${label} overlaps denied path ${blocked}`);
    }
  }
}

/** The child's whole environment. A caller's own broker descriptor is dropped: only an attached channel names one. */
function buildSafeEnv(
  spec: ConfinementLaunchSpec,
  { workspace, tmpDir }: { readonly workspace: string; readonly tmpDir: string },
): Record<string, string> {
  const entries: [string, string][] = [
    ["PATH", DEFAULT_PATH],
    ["HOME", workspace],
    ["TMPDIR", tmpDir],
  ];
  if (spec.env !== undefined) {
    for (const [key, value] of Object.entries(spec.env)) {
      if (key !== BROKER_FD_VARIABLE) {
        entries.push([key, value]);
      }
    }
  }
  if (spec.shouldAttachBroker === true) {
    entries.push([BROKER_FD_VARIABLE, "3"]);
  }
  return Object.fromEntries(entries);
}

export { assertDisjoint, buildSafeEnv, DEFAULT_PATH, shellQuote };
