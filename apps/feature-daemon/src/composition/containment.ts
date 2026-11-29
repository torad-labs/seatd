import type {
  ContainmentKey,
  ContainmentMembership,
  Members,
  Membership,
} from "@seatd/host/containment-membership.port";
import type { HostPlatform } from "@seatd/host/host-platform";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { realPathOf } from "#adapters/host-files/root-folder.adapter.ts";
import { createUserManagerLaunchd } from "#adapters/launchd/user-manager.adapter.ts";
import { createPidControl } from "#adapters/process-signals/pid-control.adapter.ts";
import { createSessionGroups } from "#adapters/session-containment/group-containment.adapter.ts";
import { createSessionScopeUsage } from "#adapters/session-containment/scope-usage.adapter.ts";
import { createSessionScopes } from "#adapters/session-containment/seat-scopes.adapter.ts";
import { createSystemdGroupSlices } from "#adapters/systemd/group-slices.adapter.ts";
import { createCgroupScopeUsage } from "#adapters/systemd/scope-usage.adapter.ts";
import { rootTagOf } from "#adapters/systemd/seat-scope-units.ts";
import { createSystemdScopeAdapter } from "#adapters/systemd/seat-scopes.adapter.ts";
import { createUserManagerSystemd } from "#adapters/systemd/user-manager.adapter.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import type { GroupContainment } from "#features/groups/group-containment.port.ts";
import type { SeatScopes } from "#features/seats/seat-scopes.port.ts";
import type { ScopeUsage } from "#features/usage/scope-usage.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ScopeRoot } from "#kernel/scope-name.ts";
import type { DaemonConfig } from "./daemon-config.ts";

/*
 * The containment a daemon's seats run in (.dev/plans/macos-support, milestone 04): the one place that chooses it for
 * the host's platform, and takes in its stead each part a caller hands in. Every containment this build holds
 * compiles into it, whichever one a host runs.
 */

const DEFAULT_SCOPE_STOP_SECONDS = 8;
const MILLIS_PER_SECOND = 1000;
/** How much longer than a scope's own stop timeout its stop command may run, so the host's fallback lands first. */
const SCOPE_CONTROL_MARGIN_MS = 2000;

/** What holds a daemon's seats: their scopes and who is in them, their use, their groups, and the user's manager. */
interface Containment {
  readonly scopes: SeatScopes;
  readonly membership: ContainmentMembership;
  readonly usage: ScopeUsage;
  readonly groups: GroupContainment;
  /** The service manager the daemon asks at its stop whether the stop is the manager's. */
  readonly userManager: UserManager;
}

/** The parts of the containment a caller may hand in, as a test's memory ones; each one absent is the host's. */
interface ContainmentParts {
  /**
   * The scopes seats run under, with who is in them when the caller knows it. A caller's scopes without it are ones
   * nothing is known to be inside, so no seat of theirs is ever taken for gone.
   */
  readonly scopes?: SeatScopes & { readonly membership?: ContainmentMembership };
  /** What seats' scopes use. */
  readonly scopeUsage?: ScopeUsage;
  /** Where groups' seats run together. */
  readonly groupContainment?: GroupContainment;
  readonly userManager?: UserManager;
}

/** What the platform's containment is built from beside the config. */
interface ContainmentDeps {
  /** The platform, its process facts, and the host's own membership, which the daemon's process reads use too. */
  readonly host: {
    readonly platform: HostPlatform;
    readonly facts: ProcessFacts;
    readonly membership: ContainmentMembership;
  };
  readonly ids: IdSource;
  readonly logger: Logger;
  readonly parts: ContainmentParts;
}

const UNKNOWN: Membership = "unknown";

/** A membership that knows nothing, for scopes a caller handed in without one. */
const UNKNOWN_MEMBERSHIP: ContainmentMembership = {
  canLeave: false,
  members: (containment: ContainmentKey): Read<Members> => ({
    kind: "unreadable",
    reason: `nothing is known of who is in ${containment.id}`,
  }),
  membership: (): Membership => UNKNOWN,
};

/** The root the daemon's scopes name, by its real path, and whether it is the default root. */
function scopeRootOf(config: DaemonConfig): ScopeRoot {
  const root = realPathOf(config.rootDir);
  let isDefault = false;
  if (config.defaultRootDir !== undefined) {
    isDefault = realPathOf(config.defaultRootDir) === root;
  }
  return { tag: rootTagOf(root), isDefault };
}

function membershipOf(deps: ContainmentDeps): ContainmentMembership {
  const given = deps.parts.scopes;
  if (given === undefined) {
    return deps.host.membership;
  }
  return given.membership ?? UNKNOWN_MEMBERSHIP;
}

/** Linux's containment: systemd user scopes and slices, read through their cgroup files. */
function systemdContainment(config: DaemonConfig, deps: ContainmentDeps): Containment {
  const { parts } = deps;
  const stopSeconds = config.seatLimits.scopeLimits.stopTimeoutSeconds ?? DEFAULT_SCOPE_STOP_SECONDS;
  return {
    scopes:
      parts.scopes ??
      createSystemdScopeAdapter({
        ids: deps.ids,
        logger: deps.logger,
        root: scopeRootOf(config),
        isUncappedAllowed: config.isUncappedAllowed,
        userBus: config.userBus,
        controlEnv: config.systemdCommandEnv,
        stopTimeoutMs: stopSeconds * MILLIS_PER_SECOND + SCOPE_CONTROL_MARGIN_MS,
      }),
    membership: membershipOf(deps),
    usage: parts.scopeUsage ?? createCgroupScopeUsage(),
    groups: parts.groupContainment ?? createSystemdGroupSlices({ controlEnv: config.systemdCommandEnv }),
    userManager:
      parts.userManager ??
      createUserManagerSystemd({
        isService: config.isManaged,
        env: config.systemdCommandEnv,
        logger: deps.logger,
      }),
  };
}

/**
 * macOS's containment: session containment, which places a seat's processes by a variable only the daemon sets and
 * finds them by it, by the seat's terminal and by descent (milestone 10). It holds no cap, which the seat service
 * says once at start, and launchd cannot say whether the session is stopping (milestone 12).
 */
function sessionContainment(config: DaemonConfig, deps: ContainmentDeps): Containment {
  const { parts, host } = deps;
  const stopSeconds = config.seatLimits.scopeLimits.stopTimeoutSeconds ?? DEFAULT_SCOPE_STOP_SECONDS;
  return {
    scopes:
      parts.scopes ??
      createSessionScopes({
        facts: host.facts,
        pids: createPidControl({ facts: host.facts }),
        ids: deps.ids,
        logger: deps.logger,
        root: scopeRootOf(config),
        stopTimeoutMs: stopSeconds * MILLIS_PER_SECOND,
      }),
    membership: membershipOf(deps),
    usage: parts.scopeUsage ?? createSessionScopeUsage({ facts: host.facts, membership: host.membership }),
    groups: parts.groupContainment ?? createSessionGroups({ facts: host.facts }),
    userManager: parts.userManager ?? createUserManagerLaunchd(),
  };
}

/** The containment for the platform the daemon runs on: systemd's on Linux, session containment on macOS. */
function containmentOf(config: DaemonConfig, deps: ContainmentDeps): Containment {
  if (deps.host.platform === "darwin") {
    return sessionContainment(config, deps);
  }
  return systemdContainment(config, deps);
}

export type { Containment, ContainmentParts };
export { containmentOf };
