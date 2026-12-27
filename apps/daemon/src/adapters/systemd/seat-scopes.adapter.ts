import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type {
  ContainmentCapabilities,
  ScopeLaunch,
  ScopeLimits,
  ScopeStopOutcome,
  SeatScopes,
  SurvivorScan,
} from "#features/seats/seat-scopes.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { isScopeOfRoot, type ScopeName, type ScopeRoot, scopeNameOf } from "#kernel/scope-name.ts";
import { CAP_NAMES } from "#kernel/seat-caps.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type ControlOutcome, runControlCommand } from "./run-control-command.ts";
import { argvPrefixOf } from "./scope-run-argv.ts";
import { LIST_SCOPES_ARGS, parseLiveScopes } from "./seat-scope-units.ts";

/** A random suffix per spawn, so a fast respawn never meets a crashed scope still deactivating. */
const SCOPE_SUFFIX_BYTES = 4;

/** Slightly above TimeoutStopSec, so systemd's own SIGKILL lands first (`pty/Lifecycle.kt:489-491`). */
const DEFAULT_STOP_TIMEOUT_MS = 10_000;
/** `systemctl stop` of a unit that is not loaded. A scope is collected the moment its cgroup empties (`pty/Lifecycle.kt:466-487`). */
const NO_SUCH_UNIT_EXIT_CODE = 5;
/**
 * Where this adapter looks for its binaries unless told otherwise: the folders only root can
 * write on Linux. The legacy also looked in `/opt/homebrew/bin`, macOS's Homebrew folder, which its
 * user owns. The daemon runs what it finds here, and systemd does not exist on macOS.
 */
const DEFAULT_BINARY_DIRECTORIES: readonly string[] = ["/usr/bin", "/bin", "/usr/local/bin"];

/**
 * Why a seat cannot start in a scope when the daemon has no way to the user's systemd: said once at
 * start, and as the reason each capped spawn is refused.
 */
const USER_BUS_UNNAMED =
  "systemd-run --user cannot reach the user's systemd: XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS " +
  "are both unset and this user has no folder in /run/user; start seatd from its user unit, or set " +
  "XDG_RUNTIME_DIR to the user's runtime folder";

/** Why no scan can count the seats of an earlier daemon, and what runs seats here all the same. */
const SYSTEMCTL_MISSING =
  "systemctl is not installed, so install systemd, or start seatd with " +
  `${SEATD_VARIABLE.allowUncapped.current}=1 to run seats without their memory and CPU limits`;

/**
 * The variables `systemd-run --user` finds the user's manager by: the manager's private socket under the runtime dir
 * when that is set, with no fallback, and the bus address only when it is not (systemd 257, traced on this host). A
 * capped seat takes them from the daemon alone, so a caller's never steers its scope to another manager.
 */
const SYSTEMD_SCOPE_VARIABLES: readonly string[] = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

/** What a systemd scope does: the kernel holds every cap, a group's slice holds caps, and nothing leaves a cgroup. */
const SYSTEMD_CAPABILITIES: ContainmentCapabilities = {
  enforcedCaps: [...CAP_NAMES, "memorySwapMax"],
  hasGroupCaps: true,
  canLeave: false,
  usage: "accounted",
};

interface Binaries {
  readonly systemdRun: string;
  readonly envBinary: string;
  readonly systemctl: string | undefined;
  readonly choom: string | undefined;
}

type WhichOptions = NonNullable<Parameters<typeof Bun.which>[1]>;

function searchPathOf(directories: readonly string[]): WhichOptions {
  // The option is spelled PATH, which the naming rule reads as a property name.
  return Object.fromEntries([["PATH", directories.join(":")]]);
}

function findBinaries(directories: readonly string[]): Binaries | undefined {
  const systemdRun = Bun.which("systemd-run", searchPathOf(directories));
  if (systemdRun === null) {
    return undefined;
  }
  const folder = systemdRun.slice(0, systemdRun.lastIndexOf("/"));
  return {
    systemdRun,
    envBinary: Bun.which("env", searchPathOf(directories)) ?? "/usr/bin/env",
    systemctl: Bun.which("systemctl", searchPathOf([folder])) ?? undefined,
    choom: Bun.which("choom", searchPathOf(directories)) ?? undefined,
  };
}

/** What every operation of the adapter shares: what it was given and what it found on the host. */
interface ScopeContext {
  readonly deps: SystemdScopesDeps;
  readonly directories: readonly string[];
  /** Undefined when the host has no `systemd-run`, so there are no scopes. */
  readonly binaries: Binaries | undefined;
  readonly isUserBusNamed: boolean;
}

/** What the daemon says once at start about a host that cannot give seats their whole scope. */
function reportStartConditions(context: ScopeContext): void {
  const { deps, directories, binaries, isUserBusNamed } = context;
  if (binaries !== undefined && !isUserBusNamed) {
    deps.logger.error(USER_BUS_UNNAMED, { searched: directories });
  }
  if (binaries !== undefined && binaries.choom === undefined) {
    // Found once, so said once. Without systemd-run there are no scopes and no reason to mention choom.
    deps.logger.warn(
      "choom is unavailable (util-linux): seats run in their scopes with their caps but without the OOM " +
        "score adjustment, so when the host runs out of memory the kernel does not prefer a seat as its victim",
      { searched: directories },
    );
  }
}

/** The exit code a control command ended with, or undefined when it was killed or never started. */
function exitCodeOf(outcome: ControlOutcome): number | undefined {
  if (outcome.kind === "exited" || outcome.kind === "incomplete") {
    return outcome.code;
  }
  return undefined;
}

async function stopScope(context: ScopeContext, scope: ScopeName): Promise<ScopeStopOutcome> {
  const { deps, binaries } = context;
  const systemctl = binaries?.systemctl;
  if (systemctl === undefined) {
    deps.logger.error("scope stop impossible: systemctl is unavailable", { scope });
    return "failed";
  }
  const outcome = await runControlCommand({
    argv: [systemctl, "--user", "stop", scope],
    env: deps.controlEnv,
    timeoutMs: deps.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS,
  });
  // Only the exit code decides a stop, so a command that exited with its output cut short still
  // answers by its code. The output was at most a diagnostic.
  const exitCode = exitCodeOf(outcome);
  if (exitCode === 0) {
    return "stopped";
  }
  if (exitCode === NO_SUCH_UNIT_EXIT_CODE) {
    return "gone";
  }
  deps.logger.warn("scope stop failed", { scope, outcome });
  return "failed";
}

// A scan answers only what it saw. A failed scan is unknown, never emptiness, and what the daemon
// does with an unknown is the seat service's to decide (`pty/Lifecycle.kt:575-592,959-1013`).
async function scanSurvivors(context: ScopeContext, timeoutMs: number): Promise<SurvivorScan> {
  const { deps, binaries } = context;
  const systemctl = binaries?.systemctl;
  if (systemctl === undefined) {
    // An unavailable control binary says nothing about scopes a previous daemon left behind.
    deps.logger.error("scope scan impossible: systemctl is unavailable; the survivors are unknown");
    return { kind: "unknown", impossible: SYSTEMCTL_MISSING };
  }
  const outcome = await runControlCommand({
    argv: [systemctl, ...LIST_SCOPES_ARGS],
    env: deps.controlEnv,
    timeoutMs,
  });
  if (outcome.kind === "exited" && outcome.code === 0) {
    const scopes = parseLiveScopes(outcome.stdout);
    if (scopes !== undefined) {
      // Another root's daemon counts its own scopes: this one counts only those its root started.
      return { kind: "known", scopes: scopes.filter((scope) => isScopeOfRoot(scope, deps.root)) };
    }
  }
  deps.logger.error("scope scan failed; the survivors are unknown", { outcome });
  return { kind: "unknown" };
}

function prepareScope(
  context: ScopeContext,
  seat: SeatName,
  placed: { readonly limits: ScopeLimits; readonly group: SeatGroup | undefined },
): ScopeLaunch | undefined {
  const { limits, group } = placed;
  const { deps, binaries, isUserBusNamed } = context;
  if (binaries === undefined) {
    if (!deps.isUncappedAllowed) {
      throw new Error(
        `systemd-run unavailable; refusing uncapped seat spawn for '${seat}' ` +
          `(set ${SEATD_VARIABLE.allowUncapped.current}=1 to override on Linux)`,
      );
    }
    deps.logger.warn("SECURITY WARNING: systemd-run unavailable; spawning a seat WITHOUT its per-seat caps", {
      seat,
    });
    return undefined;
  }
  if (!isUserBusNamed) {
    throw new Error(USER_BUS_UNNAMED);
  }
  const unit = scopeNameOf(seat, { suffix: deps.ids.token(SCOPE_SUFFIX_BYTES), rootTag: deps.root.tag });
  const { systemdRun, choom, envBinary } = binaries;
  const argvPrefix = argvPrefixOf({ systemdRun, choom, unit, limits, group });
  return {
    scope: unit,
    argvPrefix,
    isolatedPrefix(executable: string): readonly string[] {
      const prefix = [
        ...argvPrefix,
        envBinary,
        "-u",
        "XDG_RUNTIME_DIR",
        "-u",
        "DBUS_SESSION_BUS_ADDRESS",
        "--",
      ];
      // GNU env still consumes assignments after --. For an '=' path, give env an unambiguous
      // program that execs the literal argv in place without changing the process priority.
      if (executable.includes("=")) {
        return [...prefix, "/usr/bin/nice", "-n", "0", "--"];
      }
      return prefix;
    },
    env: userBusEnvOf(deps.userBus),
  };
}

/** The user manager's address as a seat's `systemd-run` reads it: the daemon's own, each one it has. */
function userBusEnvOf(userBus: SystemdScopesDeps["userBus"]): Readonly<Record<string, string>> {
  // Pairs, since the keys are variable names the naming rule would read as property names.
  const pairs: [string, string][] = [];
  if (userBus.xdgRuntimeDir !== undefined) {
    pairs.push(["XDG_RUNTIME_DIR", userBus.xdgRuntimeDir]);
  }
  if (userBus.dbusSessionBusAddress !== undefined) {
    pairs.push(["DBUS_SESSION_BUS_ADDRESS", userBus.dbusSessionBusAddress]);
  }
  return Object.fromEntries(pairs);
}

export interface SystemdScopesDeps {
  readonly ids: IdSource;
  readonly logger: Logger;
  /** The root this daemon's scopes name, and the only one whose scopes it counts (docs/agent-integration.md, section 10.2). */
  readonly root: ScopeRoot;
  /** Whether a seat may run with no scope when `systemd-run` is missing. Config decides, never a spawn frame. */
  readonly isUncappedAllowed: boolean;
  /** Where `systemd-run`, `env` and `choom` are searched, in order. `systemctl` is taken from `systemd-run`'s own folder. */
  readonly binaryDirectories?: readonly string[];
  /** How long `systemctl stop` runs before it is killed. */
  readonly stopTimeoutMs?: number;
  /**
   * How a seat's `systemd-run --user` reaches the user's systemd: the values capped seats are given.
   * With neither, systemd's user commands refuse to run, so a capped spawn is refused first, saying so.
   */
  readonly userBus: {
    readonly xdgRuntimeDir: string | undefined;
    readonly dbusSessionBusAddress: string | undefined;
  };
  /** The whole environment `systemctl --user` runs with; absent, it inherits the daemon's. */
  readonly controlEnv?: Readonly<Record<string, string>> | undefined;
}

/**
 * The real `SeatScopes`: each seat runs in its own transient user scope, started by
 * `systemd-run --user --scope` and stopped by `systemctl --user stop`. The scope is what bounds a
 * seat's memory, tasks and CPU, and what lets the daemon prove nothing of a seat survives it.
 */
export function createSystemdScopeAdapter(deps: SystemdScopesDeps): SeatScopes {
  const directories = deps.binaryDirectories ?? DEFAULT_BINARY_DIRECTORIES;
  const context: ScopeContext = {
    deps,
    directories,
    binaries: findBinaries(directories),
    isUserBusNamed:
      deps.userBus.xdgRuntimeDir !== undefined || deps.userBus.dbusSessionBusAddress !== undefined,
  };
  reportStartConditions(context);
  return {
    containment: "systemd",
    capabilities: SYSTEMD_CAPABILITIES,
    variables: SYSTEMD_SCOPE_VARIABLES,
    prepare: (
      seat: SeatName,
      limits: ScopeLimits,
      placement?: { readonly group?: SeatGroup | undefined },
    ): ScopeLaunch | undefined => prepareScope(context, seat, { limits, group: placement?.group }),
    stop: (scope: ScopeName): Promise<ScopeStopOutcome> => stopScope(context, scope),
    reclaimCommandOf: (scopes: readonly ScopeName[]): string => `systemctl --user stop ${scopes.join(" ")}`,
    listSurvivors: (timeoutMs: number): Promise<SurvivorScan> => scanSurvivors(context, timeoutMs),
  };
}

export { DEFAULT_BINARY_DIRECTORIES, findBinaries, SYSTEMD_SCOPE_VARIABLES, USER_BUS_UNNAMED };
