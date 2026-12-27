import { type ControlOutcome, runControlCommand } from "./run-control-command.ts";
import {
  DEFAULT_BINARY_DIRECTORIES,
  findBinaries,
  type SystemdScopesDeps,
  USER_BUS_UNNAMED,
} from "./seat-scopes.adapter.ts";

/** How long the startup probe waits for `systemctl --user` before treating the user manager as unreachable. */
const PROBE_TIMEOUT_MS = 5000;
/** Minimal read-only user-manager query (~15 B stdout, so it can never trip runControlCommand's output cap). */
const PROBE_USER_MANAGER_ARGS: readonly string[] = ["--user", "show", "--no-pager", "--property=Version"];

type SystemdScopesProbe =
  | { readonly kind: "available" }
  | { readonly kind: "unavailable"; readonly reason: string };

const AVAILABLE: SystemdScopesProbe = { kind: "available" };

function unavailable(reason: string): SystemdScopesProbe {
  return { kind: "unavailable", reason };
}

function probeFailureReasonOf(outcome: ControlOutcome): string {
  if (outcome.kind === "exited") {
    const detail = outcome.stderr.trim();
    if (detail.length > 0) {
      return `systemctl --user exited ${outcome.code}: ${detail}`;
    }
    return `systemctl --user exited ${outcome.code}`;
  }
  if (outcome.kind === "killed") {
    return `systemctl --user was killed by ${outcome.signal}`;
  }
  return `systemctl --user did not answer: ${outcome.reason}`;
}

function isNonEmpty(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

/**
 * Checks whether this host can start and scan systemd user scopes: `systemd-run` and `systemctl` exist, a user bus
 * is named, and `systemctl --user show --no-pager --property=Version` answers. Used at daemon startup when
 * `SEATD_ALLOW_UNCAPPED=1` lets Linux fall back to session containment on systemd-less hosts (containers, WSL)
 * without downgrading hosts whose systemd user manager works.
 */
async function probeSystemdScopes(options: {
  readonly userBus: SystemdScopesDeps["userBus"];
  readonly controlEnv?: Readonly<Record<string, string>> | undefined;
  readonly binaryDirectories?: readonly string[] | undefined;
  readonly timeoutMs?: number | undefined;
}): Promise<SystemdScopesProbe> {
  const directories = options.binaryDirectories ?? DEFAULT_BINARY_DIRECTORIES;
  const binaries = findBinaries(directories);
  if (binaries === undefined) {
    return unavailable("systemd-run is not installed");
  }
  if (binaries.systemctl === undefined) {
    return unavailable("systemctl is not installed beside systemd-run");
  }
  const isUserBusNamed =
    isNonEmpty(options.userBus.xdgRuntimeDir) || isNonEmpty(options.userBus.dbusSessionBusAddress);
  if (!isUserBusNamed) {
    return unavailable(USER_BUS_UNNAMED);
  }
  const outcome = await runControlCommand({
    argv: [binaries.systemctl, ...PROBE_USER_MANAGER_ARGS],
    env: options.controlEnv,
    timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
  });
  if (outcome.kind === "exited" && outcome.code === 0) {
    return AVAILABLE;
  }
  return unavailable(probeFailureReasonOf(outcome));
}

export type { SystemdScopesProbe };
export { probeSystemdScopes };
