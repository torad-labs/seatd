import type {
  ContainmentKey,
  ContainmentMembership,
  Members,
  Membership,
} from "@seatd/host/containment-membership.port";
import type { HostPlatform } from "@seatd/host/host-platform";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { createSessionMembership } from "@seatd/host/session-membership";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { realPathOf } from "#adapters/host-files/root-folder.adapter.ts";
import { createUserManagerLaunchd } from "#adapters/launchd/user-manager.adapter.ts";
import { createPidControl } from "#adapters/process-signals/pid-control.adapter.ts";
import { createSessionGroups } from "#adapters/session-containment/group-containment.adapter.ts";
import type { OwnProcess } from "#adapters/session-containment/own-processes.ts";
import { createSessionScopeUsage } from "#adapters/session-containment/scope-usage.adapter.ts";
import { createSessionScopes } from "#adapters/session-containment/seat-scopes.adapter.ts";
import { createSystemdGroupSlices } from "#adapters/systemd/group-slices.adapter.ts";
import { createCgroupScopeUsage } from "#adapters/systemd/scope-usage.adapter.ts";
import { rootTagOf } from "#adapters/systemd/seat-scope-units.ts";
import { createSystemdScopeAdapter } from "#adapters/systemd/seat-scopes.adapter.ts";
import { probeSystemdScopes } from "#adapters/systemd/systemd-scopes-probe.adapter.ts";
import { createUserManagerSystemd } from "#adapters/systemd/user-manager.adapter.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import type { GroupContainment } from "#features/groups/group-containment.port.ts";
import type { HeldTerminals } from "#features/seats/held-terminals.service.ts";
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
  /** Test seam: directories where Linux systemd binaries are searched instead of the default system folders. */
  readonly systemdBinaryDirectories?: readonly string[];
}

/** Which containment holds seats: systemd user scopes/slices on Linux, or placement-variable session containment. */
type ContainmentKind = "systemd" | "session";

/** The containment chosen at daemon startup and, on a Linux fallback, why systemd scopes were unavailable. */
interface ContainmentPlan {
  readonly kind: ContainmentKind;
  readonly fallbackReason?: string | undefined;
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
  /** The terminal holder's side of the launcher, which knows the holder's process; none when the daemon has no holder. */
  readonly holding: Pick<HeldTerminals, "holderProcess"> | undefined;
  readonly parts: ContainmentParts;
  /** The containment mode resolved at startup; absent, platform default (session on macOS, systemd on Linux). */
  readonly plan?: ContainmentPlan | undefined;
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
        ...(parts.systemdBinaryDirectories !== undefined && {
          binaryDirectories: parts.systemdBinaryDirectories,
        }),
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

function sessionUserManagerOf(config: DaemonConfig, deps: ContainmentDeps): UserManager {
  if (deps.parts.userManager !== undefined) {
    return deps.parts.userManager;
  }
  if (deps.host.platform === "linux") {
    return createUserManagerSystemd({
      isService: config.isManaged,
      env: config.systemdCommandEnv,
      logger: deps.logger,
    });
  }
  return createUserManagerLaunchd();
}

function sessionMembershipOf(deps: ContainmentDeps): ContainmentMembership {
  if (deps.parts.scopes !== undefined) {
    return membershipOf(deps);
  }
  if (deps.host.platform === "linux" && !deps.host.membership.canLeave) {
    return createSessionMembership({ facts: deps.host.facts });
  }
  return deps.host.membership;
}

/** The daemon, and the holder that answered it last: what session containment leaves out of every seat. */
function ownProcessesOf(config: DaemonConfig, deps: ContainmentDeps): readonly OwnProcess[] {
  const daemon: OwnProcess = { pid: config.pid };
  const holder = deps.holding?.holderProcess;
  if (holder === undefined || holder.kind === "brokenWelcome") {
    return [daemon];
  }
  if (holder.kind === "life") {
    return [daemon, holder.life];
  }
  return [daemon, { pid: holder.pid }];
}

/**
 * Session containment: places a seat's processes by a variable only the daemon sets and finds them by it, by the
 * seat's terminal and by descent (milestone 10). Used on macOS, and on Linux when `SEATD_ALLOW_UNCAPPED=1` is set on
 * a host without a working systemd user manager (containers, WSL). It holds no cap, which the seat service says once
 * at start.
 */
function sessionContainment(config: DaemonConfig, deps: ContainmentDeps): Containment {
  const { parts, host } = deps;
  const stopSeconds = config.seatLimits.scopeLimits.stopTimeoutSeconds ?? DEFAULT_SCOPE_STOP_SECONDS;
  const membership = sessionMembershipOf(deps);
  const ownProcesses = (): readonly OwnProcess[] => ownProcessesOf(config, deps);
  return {
    scopes:
      parts.scopes ??
      createSessionScopes({
        facts: host.facts,
        pids: createPidControl({ signals: createProcessSignals({ facts: host.facts }) }),
        ids: deps.ids,
        logger: deps.logger,
        root: scopeRootOf(config),
        stopTimeoutMs: stopSeconds * MILLIS_PER_SECOND,
        ownProcesses,
      }),
    membership,
    usage: parts.scopeUsage ?? createSessionScopeUsage({ facts: host.facts, membership }),
    groups: parts.groupContainment ?? createSessionGroups({ facts: host.facts, ownProcesses }),
    userManager: sessionUserManagerOf(config, deps),
  };
}

/**
 * Adjusts the host's membership when Linux falls back to session containment, so `buildBase` (processObserver,
 * leaderStart, inbox) and `containmentOf` read the same `SEATD_SCOPE` placement variables.
 */
function hostForContainment<
  Host extends {
    readonly platform: HostPlatform;
    readonly facts: ProcessFacts;
    readonly membership: ContainmentMembership;
  },
>(host: Host, plan: ContainmentPlan, hasGivenScopes: boolean): Host {
  if (plan.kind === "session" && host.platform === "linux" && !hasGivenScopes) {
    return { ...host, membership: createSessionMembership({ facts: host.facts }) };
  }
  return host;
}

/**
 * Decides the daemon's containment at startup. macOS always uses session containment; Linux uses systemd unless the
 * operator opted into uncapped seats (`SEATD_ALLOW_UNCAPPED=1`) AND systemd user scopes cannot run on this host.
 */
async function planContainment(
  config: DaemonConfig,
  options: {
    readonly platform: HostPlatform;
    readonly hasGivenScopes: boolean;
    readonly systemdBinaryDirectories?: readonly string[] | undefined;
  },
): Promise<ContainmentPlan> {
  if (options.platform === "darwin") {
    return { kind: "session" };
  }
  if (options.hasGivenScopes || !config.isUncappedAllowed) {
    return { kind: "systemd" };
  }
  const probe = await probeSystemdScopes({
    userBus: config.userBus,
    controlEnv: config.systemdCommandEnv,
    binaryDirectories: options.systemdBinaryDirectories,
  });
  if (probe.kind === "available") {
    return { kind: "systemd" };
  }
  return { kind: "session", fallbackReason: probe.reason };
}

function defaultPlanOf(platform: HostPlatform): ContainmentPlan {
  if (platform === "darwin") {
    return { kind: "session" };
  }
  return { kind: "systemd" };
}

/** The containment for the platform and resolved startup plan. */
function containmentOf(config: DaemonConfig, deps: ContainmentDeps): Containment {
  const plan = deps.plan ?? defaultPlanOf(deps.host.platform);
  if (plan.kind === "session") {
    if (plan.fallbackReason !== undefined) {
      deps.logger.warn(
        "SECURITY WARNING: systemd user scopes are unavailable; falling back to session containment " +
          `(${SEATD_VARIABLE.allowUncapped.current}=1): seats run without per-seat resource caps`,
        { reason: plan.fallbackReason },
      );
    }
    return sessionContainment(config, deps);
  }
  return systemdContainment(config, deps);
}

/** Resolves the startup containment plan and adjusts Linux host membership when falling back to session containment. */
async function resolveContainmentHost<
  Host extends {
    readonly platform: HostPlatform;
    readonly facts: ProcessFacts;
    readonly membership: ContainmentMembership;
  },
>(
  config: DaemonConfig,
  parts: ContainmentParts & { readonly host: Host },
): Promise<{ readonly host: Host; readonly plan: ContainmentPlan }> {
  const hasGivenScopes = parts.scopes !== undefined;
  const plan = await planContainment(config, {
    platform: parts.host.platform,
    hasGivenScopes,
    systemdBinaryDirectories: parts.systemdBinaryDirectories,
  });
  return { host: hostForContainment(parts.host, plan, hasGivenScopes), plan };
}

export type { Containment, ContainmentKind, ContainmentParts, ContainmentPlan };
export { containmentOf, hostForContainment, planContainment, resolveContainmentHost, scopeRootOf };
