import type { ServiceManager } from "@seatd/host/host-service.port";
import type { ProofFinding } from "@seatd/protocol/root-folder";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { longestSeatNameIn } from "#adapters/host-files/inbox-folder.adapter.ts";
import type { LogLevel } from "#adapters/json-logger/json-logger.adapter.ts";
import { type AttachTokenLimits, DEFAULT_ATTACH_TOKEN_LIMITS } from "#features/access/access.service.ts";
import { DECLARATIONS_SETTINGS } from "#features/declarations/declarations-settings.policy.ts";
import { DEFAULT_EVENT_LIMITS, type EventLimits } from "#features/events/event.types.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { HARNESS_SETTINGS } from "#features/harnesses/harness-settings.policy.ts";
import { SCREEN_SETTINGS } from "#features/screen/screen-settings.policy.ts";
import type { ProviderTrustSettings } from "#features/seats/provider-trust.policy.ts";
import type { SeatLimits } from "#features/seats/seat.service.ts";
import { SEAT_SETTINGS } from "#features/seats/seat-settings.policy.ts";
import type { SubmitLimits } from "#features/submit/submit.types.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { RoleName } from "#kernel/principal.ts";
import type { CapCeilings } from "#kernel/seat-caps.ts";
import { SEAT_NAME_MAX_BYTES } from "#kernel/seat-name.ts";
import { groupCapCeilingsOf, seatCapCeilingsOf, seatWeightsOf } from "./cap-ceilings.ts";
import {
  type Env,
  envValue,
  isCanonicalAbsolute,
  logLevelOf,
  refuseExtensions,
  rolesOf,
  seatEnvOf,
  seatLimitsOf,
  setting,
} from "./daemon-environment.ts";
import { rootFolderOf } from "./daemon-root-folder.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";
import {
  activityHistorySettingsOf,
  deliverySettingsOf,
  environmentDenylistOf,
  executionPolicyOf,
  homeDirOf,
} from "./runtime-settings.ts";
import { type UserBus, userRuntimeOf } from "./user-runtime.ts";

/** The longest name a new seat may have under `rootDir`: what its inbox socket leaves, never past 64 bytes. */
function nameMaxBytesOf(rootDir: string, socketPathBytes: number | undefined): number | undefined {
  if (socketPathBytes === undefined) {
    return undefined;
  }
  return Math.min(SEAT_NAME_MAX_BYTES, longestSeatNameIn(rootDir, socketPathBytes));
}

/** No service manager: a daemon started by hand, or a test's. */
const UNMANAGED: ServiceManager = { isManaged: false, ownVariables: [] };

/**
 * The harness catalog the environment configures, and the name its profiles were set under, if any. A
 * value the daemon cannot use stops it here.
 */
function harnessCatalogOf(
  env: Env,
  envDenylist: readonly string[],
): {
  readonly catalog: HarnessCatalog;
  readonly variable: string | undefined;
} {
  const read = setting(env, HARNESS_SETTINGS.harnessProfiles);
  const catalog = harnessCatalogFrom(read?.value ?? HARNESS_SETTINGS.harnessProfiles.defaultValue, {
    envDenylist,
  });
  if (!catalog.ok) {
    throw new Error(`${read?.name ?? HARNESS_SETTINGS.harnessProfiles.current} ${catalog.error}`);
  }
  return { catalog: catalog.value, variable: read?.name };
}

/**
 * The local harness override: the basename is the harness, and its parent is an absolute canonical
 * directory, which also rejects the harness's name alone under `/` (the legacy's predicate,
 * `Main.kt:390-392`).
 */
function localHarnessBinOf(env: Env, localHarness: string | undefined): string | undefined {
  const read = setting(env, SEAT_SETTINGS.localHarnessBin);
  const bin = read?.value ?? SEAT_SETTINGS.localHarnessBin.defaultValue;
  if (bin === undefined) {
    return undefined;
  }
  const parent = bin.slice(0, bin.lastIndexOf("/"));
  const isValid =
    localHarness !== undefined &&
    bin.endsWith(`/${localHarness}`) &&
    parent.length > 0 &&
    isCanonicalAbsolute(parent);
  if (!isValid) {
    throw new Error(
      `${read?.name} must be an absolute canonical path ending in /${localHarness} (got '${bin}')`,
    );
  }
  return bin;
}

function providerBinDirOf(env: Env): string | undefined {
  const read = setting(env, SEAT_SETTINGS.providerBinDir);
  const dir = read?.value ?? SEAT_SETTINGS.providerBinDir.defaultValue;
  if (dir !== undefined && !isCanonicalAbsolute(dir)) {
    throw new Error(`${read?.name} must be an absolute canonical directory path (got '${dir}')`);
  }
  return dir;
}

/**
 * The daemon executable's own directory: a provider installed beside the daemon resolves ahead of the
 * standard directories (`server/Dispatch.kt:210-211,276-280`). The trust policy's hardened-directory
 * check still runs at resolution time.
 */
function daemonDirOf(execPath: string): string | undefined {
  const slash = execPath.lastIndexOf("/");
  if (slash > 0) {
    return execPath.slice(0, slash);
  }
  return undefined;
}

function trustSettingsOf(overrides: {
  readonly harnesses: HarnessCatalog;
  readonly localHarnessBin: string | undefined;
  readonly providerBinDir: string | undefined;
  readonly execPath: string;
  readonly homeDir: string;
  readonly env: Env;
}): ProviderTrustSettings {
  const { harnesses, localHarnessBin, providerBinDir, execPath, homeDir } = overrides;
  return {
    execPolicy: executionPolicyOf(overrides.env),
    searchPath: envValue(overrides.env, "PATH"),
    seatPath: envValue(overrides.env, SEATD_VARIABLE.seatPath.current),
    allowlist: harnesses.allowlist,
    localHarnessBasename: harnesses.localHarnessBasename,
    localHarnessOverride: localHarnessBin,
    providerBinDirOverride: providerBinDir,
    daemonExecutableDir: daemonDirOf(execPath),
    homeDir,
  };
}

/**
 * Whether a seat may run scopeless when `systemd-run` is missing: `1` allows it, and unset or any other
 * value does not. All three spellings are one setting: the legacy or-ed its two, and now two that
 * disagree stop the daemon instead (docs/cli-reference.md section 2).
 */
function uncappedAllowedOf(env: Env): boolean {
  const read = setting(env, SEAT_SETTINGS.allowUncapped);
  if (read === undefined) {
    return SEAT_SETTINGS.allowUncapped.defaultValue;
  }
  return read.value === "1";
}

/**
 * Where the seats' terminals live: in the terminal holder, the default, or in this process when
 * `SEATD_TERMINAL_HOLDER` is `off` (docs/architecture.md section 6.5). Any other value stops the daemon.
 */
function terminalHolderOf(env: Env): "on" | "off" {
  const read = setting(env, SEAT_SETTINGS.terminalHolder);
  if (read === undefined) {
    return SEAT_SETTINGS.terminalHolder.defaultValue;
  }
  const { name, value } = read;
  if (value === "on" || value === "off") {
    return value;
  }
  throw new Error(`${name} must be on or off (got '${value}')`);
}

/**
 * Whether the seats a graceful drain stopped resume in their own sessions once the daemon can start
 * them again (`SEATD_RESUME_AFTER_DRAIN`, docs/cli-reference.md section 2.5): `off`, the default, or
 * `on`. Any other value stops the daemon.
 */
function resumeAfterDrainOf(env: Env): "on" | "off" {
  const read = setting(env, DECLARATIONS_SETTINGS.resumeAfterDrain);
  if (read === undefined) {
    return DECLARATIONS_SETTINGS.resumeAfterDrain.defaultValue;
  }
  const { name, value } = read;
  if (value === "on" || value === "off") {
    return value;
  }
  throw new Error(`${name} must be on or off (got '${value}')`);
}

/**
 * Everything the daemon reads from its environment, parsed and validated once, as the legacy's
 * `SeatdRuntimeConfig.fromEnvironment` does (`Main.kt:711-745`). A blank value is absent, so
 * `KEY=` keeps the default. A malformed operator value throws: the daemon fails loudly at start
 * rather than running on a knob systemd or the seat machine would refuse later.
 */
export interface DaemonConfig {
  readonly rootDir: AbsolutePath;
  /** The root found when none is named; the seat scopes that name no root are its daemon's alone. */
  readonly defaultRootDir: AbsolutePath | undefined;
  readonly socketPath: AbsolutePath;
  readonly databasePath: AbsolutePath;
  readonly hostTokenPath: AbsolutePath;
  /**
   * The client roles this daemon trusts, in configured order (`SEATD_ROLES`,
   * docs/architecture.md section 2). Each gets `<root>/<role>.token` at each start. Empty when
   * unset, so no client can authenticate as a role.
   */
  readonly roles: readonly RoleName[];
  readonly logLevel: LogLevel;
  readonly pid: number;
  readonly seatLimits: SeatLimits;
  /** The most a caller may set each of a group's caps to (`SEATD_GROUP_*_CEILING`, 28-seat-groups.md). */
  readonly groupCapCeilings: CapCeilings;
  /** Whether a seat may run scopeless when `systemd-run` is missing (`SEATD_ALLOW_UNCAPPED`). */
  readonly isUncappedAllowed: boolean;
  readonly trustSettings: ProviderTrustSettings;
  /**
   * The harness profiles: the built-in ones, and the ones `SEATD_HARNESS_PROFILES` adds
   * (docs/harness-profiles.md section 3). Trust's allowlist and local harness name are read from it.
   * The root adds the profiles file's after them, and reloads that file on SIGHUP.
   */
  readonly harnesses: HarnessCatalog;
  /** `<root>/harness-profiles.json`, the profiles read at start and at each reload (docs/harness-profiles.md section 3). */
  readonly harnessProfilesPath: AbsolutePath;
  readonly isolationConfigPath?: string | undefined;
  /**
   * The name `SEATD_HARNESS_PROFILES` was set under, or undefined when it was not. The variable is still
   * read, once at start, so a reload never changes its profiles, and the daemon says so when it starts.
   */
  readonly harnessProfilesVariable: string | undefined;
  /**
   * Whether the seats a graceful drain stopped resume in their own sessions once the daemon can start them
   * again (`SEATD_RESUME_AFTER_DRAIN`, docs/cli-reference.md section 2.5). Never after a crash.
   */
  readonly resumeAfterDrain: "on" | "off";
  /**
   * The daemon's own identity and locale variables, handed to the seats it starts from a
   * declaration. A `spawn` verb carries its caller's environment; a declared start has no caller,
   * so the daemon is the one whose `HOME` and `LANG` the seat should see (docs/cli-reference.md
   * section 2.4). Never a secret, and never `TERM`: the terminal adapter sets that for its PTY.
   */
  readonly seatEnv: Readonly<Record<string, string>>;
  readonly attachTokenLimits: AttachTokenLimits;
  readonly eventLimits: EventLimits;
  readonly submitLimits: SubmitLimits;
  readonly notificationTimeoutMs?: number;
  /** How long a typed message has to show in its transcript, `SEATD_PASTE_CONFIRM_WINDOW_MS`. Absent, 180 s. */
  readonly pasteConfirmWindowMs?: number | undefined;
  readonly modalHoldWindowMs?: number;
  readonly inputWaitWindowMs?: number;
  /** How long a message waits for text on a screen with no known input to go, `SEATD_DRAFT_WAIT_WINDOW_MS`. Absent, 20 s. */
  readonly draftWaitWindowMs?: number;
  /**
   * The environment `systemctl --user` runs with when it stops a seat's scope or lists the survivors.
   * Absent, it inherits the daemon's. When the daemon's names neither `XDG_RUNTIME_DIR` nor
   * `DBUS_SESSION_BUS_ADDRESS`, systemd's commands cannot find the user's systemd, so the daemon's own
   * environment is given with the user's runtime folder added, when that folder is the user's
   * (docs/agent-integration.md section 10). Capped seats get the same folder through `userBus`.
   */
  readonly systemdCommandEnv: Readonly<Record<string, string>> | undefined;
  /** The daemon's ways to the user's systemd, which its scopes give each capped seat's `systemd-run`. */
  readonly userBus: UserBus;
  /** Overrides the screen engine's library path; absent, the engine's own default is used. */
  readonly screenEngineLibrary: string | undefined;
  readonly scrollbackLines?: number;
  /** The most changes of activity kept per seat, `SEATD_ACTIVITY_HISTORY_ENTRIES`; the oldest is dropped first. */
  readonly activityHistoryEntries?: number | undefined;
  /**
   * Where the seats' terminals live (`SEATD_TERMINAL_HOLDER`, docs/architecture.md section 6.5): in the
   * terminal holder, so a release of this daemon ends no seat, or `off`, in this process as before the split.
   */
  readonly terminalHolder: "on" | "off";
  /** Whether a service manager runs this daemon, which then never starts the holder itself. */
  readonly isManaged: boolean;
  /** The service manager's own variables, which no program the daemon starts, and no seat, inherits. */
  readonly managerVariables: readonly string[];
}

export interface DaemonConfigOptions {
  readonly env: Env;
  readonly pid: number;
  readonly cwd: string;
  /** The daemon executable's own path, whose directory is a provider resolution source. */
  readonly execPath: string;
  /**
   * The host's memory in bytes, which a memory setting written as a share of it is taken of when it is a ceiling.
   * Absent when it could not be read, and then such a setting stops the daemon.
   */
  readonly hostMemoryBytes?: number | undefined;
  /**
   * The longest socket path the host binds, in bytes (`socketPathBytesOf`), which bounds a new seat's name so its
   * inbox socket fits under the root. Absent, as for a test's config, only 64 bytes bounds it.
   */
  readonly socketPathBytes?: number | undefined;
  /**
   * The service manager that runs the daemon, as the host's platform tells it from the environment. Absent, none
   * does, as for a test's config.
   */
  readonly serviceManager?: ServiceManager | undefined;
  /** Looks at the legacy root's host token, which decides the default root (docs/cli-reference.md section 3.2). */
  findLegacyProof(path: string): ProofFinding;
  /**
   * The runtime folder systemd-logind made for the daemon's user, when it is that user's. Asked only
   * when the environment names no way to reach the user's systemd.
   */
  findUserRuntimeDir(): string | undefined;
}

export function loadDaemonConfig(options: DaemonConfigOptions): DaemonConfig {
  const { env, pid, cwd, execPath } = options;
  const homeDir = homeDirOf(env);
  const root = rootFolderOf(env, (path: string): ProofFinding => options.findLegacyProof(path));
  const serviceManager = options.serviceManager ?? UNMANAGED;
  // A seat's start refuses the manager's variables from its caller as it refuses the operator's denylist.
  const envDenylist = [...environmentDenylistOf(env), ...serviceManager.ownVariables];
  const { catalog: harnesses, variable: harnessProfilesVariable } = harnessCatalogOf(env, envDenylist);
  const localHarnessBin = localHarnessBinOf(env, harnesses.localHarnessBasename);
  const providerBinDir = providerBinDirOf(env);
  const runtime = userRuntimeOf(env, {
    findUserRuntimeDir: (): string | undefined => options.findUserRuntimeDir(),
    managerVariables: serviceManager.ownVariables,
  });
  refuseExtensions(env);
  const { hostMemoryBytes } = options;
  const seatBase = seatLimitsOf(env, { cwd });
  const scopeLimits = { ...seatBase.scopeLimits, ...seatWeightsOf(env) };

  return {
    ...root,
    isolationConfigPath: envValue(env, SEATD_VARIABLE.isolationConfig.current),
    roles: rolesOf(env),
    logLevel: logLevelOf(env),
    pid,
    seatLimits: {
      ...seatBase,
      scopeLimits,
      capCeilings: seatCapCeilingsOf(env, { scopeLimits, hostMemoryBytes }),
      envDenylist,
      nameMaxBytes: nameMaxBytesOf(root.rootDir, options.socketPathBytes),
    },
    groupCapCeilings: groupCapCeilingsOf(env, { hostMemoryBytes }),
    isUncappedAllowed: uncappedAllowedOf(env),
    trustSettings: trustSettingsOf({ harnesses, localHarnessBin, providerBinDir, execPath, homeDir, env }),
    harnesses,
    harnessProfilesVariable,
    resumeAfterDrain: resumeAfterDrainOf(env),
    seatEnv: seatEnvOf(env),
    attachTokenLimits: DEFAULT_ATTACH_TOKEN_LIMITS,
    eventLimits: DEFAULT_EVENT_LIMITS,
    ...deliverySettingsOf(env),
    ...activityHistorySettingsOf(env),
    systemdCommandEnv: runtime.systemdCommandEnv,
    userBus: runtime.userBus,
    screenEngineLibrary:
      setting(env, SCREEN_SETTINGS.screenEngineLibrary)?.value ??
      SCREEN_SETTINGS.screenEngineLibrary.defaultValue,
    terminalHolder: terminalHolderOf(env),
    isManaged: serviceManager.isManaged,
    managerVariables: serviceManager.ownVariables,
  };
}
