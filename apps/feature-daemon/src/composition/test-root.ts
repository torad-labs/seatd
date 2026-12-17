import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { createSimBackend, type SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { DEFAULT_ATTACH_TOKEN_LIMITS } from "#features/access/access.service.ts";
import type { DaemonExitCode } from "#features/daemon/daemon.service.ts";
import {
  createShutdownSignalsMemory,
  type ShutdownSignalsMemory,
} from "#features/daemon/shutdown-signals.memory.ts";
import { createUserManagerMemory } from "#features/daemon/user-manager.memory.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import { DECLARATIONS_SETTINGS } from "#features/declarations/declarations-settings.policy.ts";
import { DEFAULT_EVENT_LIMITS } from "#features/events/event.types.ts";
import { createGroupContainmentMemory } from "#features/groups/group-containment.memory.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { HARNESS_PROFILES_FILE, HARNESS_SETTINGS } from "#features/harnesses/harness-settings.policy.ts";
import type { ProcessSpec, SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseRoleName, type RoleName } from "#kernel/principal.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import type { EndingRoot } from "./daemon-finish.ts";
import { createDaemonRoot, type DaemonRoot, type DaemonRootParts } from "./daemon-root.ts";
import { harnessCatalogFrom } from "./harness-profile-config.ts";
import { platformHost } from "./platform.ts";
import { testHomeOf } from "./test-root-home.ts";
import { TEST_ROOT_REACH, testRootGroupCapCeilings, testRootSeatLimits } from "./test-root-limits.ts";
import { rootStorageFor, type TestStorage } from "./test-root-storage.ts";

const FIRST_SIM_PID = 900_000;

/** What SQLite takes in place of a file path to keep a database in process memory. */
const IN_MEMORY_DATABASE = ":memory:";

/**
 * The default sim seat: greets on its first input and stays alive, so a plain spawn/write/read
 * round works with no script of the test's own.
 */
function greetingScript(): SimScript {
  return {
    turns: [
      {
        output: new TextEncoder().encode("sim seat ready\r\n"),
        exitCode: undefined,
      },
    ],
  };
}

function joinPath(dir: AbsolutePath, name: string): AbsolutePath {
  const parsed = parseAbsolutePath(`${dir}/${name}`);
  if (!parsed.ok) {
    throw new Error(`${dir}/${name} is not an absolute path`);
  }
  return parsed.value;
}

/** A database path is a name SQLite opens: a file path, or `:memory:`, which holds no slash. */
function isDatabasePath(raw: string): raw is AbsolutePath {
  return raw.length > 0 && !raw.includes("\u0000");
}

function databasePathFor(rootDir: AbsolutePath, storage: TestStorage): AbsolutePath {
  if (storage !== "sqlite-in-memory") {
    return joinPath(rootDir, "seatd.db");
  }
  if (!isDatabasePath(IN_MEMORY_DATABASE)) {
    throw new Error("the in-memory database name is not a database path");
  }
  return IN_MEMORY_DATABASE;
}

function roleNameOf(raw: string): RoleName {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`${SEATD_VARIABLE.roles.current} names '${raw}', which is not a role name`);
  }
  return parsed.value;
}

/** The built-in profiles and the configured ones, refused as the daemon's configuration refuses them. */
function harnessCatalogOf(harnessProfiles: string | undefined): HarnessCatalog {
  const catalog = harnessCatalogFrom(harnessProfiles);
  if (!catalog.ok) {
    throw new Error(`${SEATD_VARIABLE.harnessProfiles.current} ${catalog.error}`);
  }
  return catalog.value;
}

function configFor(options: TestRootOptions, storage: TestStorage, harnesses: HarnessCatalog): DaemonConfig {
  const { rootDir } = options;
  const searchPath = [options.providerBinDir, "/usr/local/bin", "/usr/bin", "/bin"]
    .filter((part) => part !== undefined)
    .join(":");
  return {
    rootDir,
    defaultRootDir: undefined,
    socketPath: joinPath(rootDir, "seatd.sock"),
    databasePath: databasePathFor(rootDir, storage),
    hostTokenPath: joinPath(rootDir, "host.token"),
    roles: (options.roles ?? []).map(roleNameOf),
    logLevel: "error",
    pid: process.pid,
    seatLimits: testRootSeatLimits(options.maxSeats, rootDir),
    groupCapCeilings: testRootGroupCapCeilings(),
    isUncappedAllowed: true,
    trustSettings: {
      execPolicy: options.execPolicy ?? "any",
      searchPath,
      allowlist: harnesses.allowlist,
      localHarnessBasename: harnesses.localHarnessBasename,
      localHarnessOverride: undefined,
      providerBinDirOverride: options.providerBinDir,
      daemonExecutableDir: undefined,
      homeDir: testHomeOf(rootDir),
    },
    harnesses,
    harnessProfilesPath: joinPath(rootDir, HARNESS_PROFILES_FILE),
    harnessProfilesVariable: harnessProfilesVariableOf(options),
    resumeAfterDrain: options.resumeAfterDrain ?? DECLARATIONS_SETTINGS.resumeAfterDrain.defaultValue,
    seatEnv: Object.fromEntries([
      ["HOME", options.transcriptHomeDir ?? testHomeOf(rootDir)],
      ["SHELL", "/bin/bash"],
      ["PATH", searchPath],
    ]),
    attachTokenLimits: DEFAULT_ATTACH_TOKEN_LIMITS,
    eventLimits: DEFAULT_EVENT_LIMITS,
    submitLimits: { maxAttempts: 3, waitMs: 2000, pollMs: 5 },
    ...TEST_ROOT_REACH,
    screenEngineLibrary: options.screenEngineLibrary,
    terminalHolder: terminalHolderSettingOf(options),
    isManaged: false,
    managerVariables: [],
    activityHistoryEntries: options.activityHistoryEntries,
    pasteConfirmWindowMs: options.pasteConfirmWindowMs,
  };
}

/** The name the variable's profiles were set under: a test's profiles stand for `SEATD_HARNESS_PROFILES`. */
function harnessProfilesVariableOf(options: TestRootOptions): string | undefined {
  if (options.harnessProfiles === undefined) {
    return undefined;
  }
  return HARNESS_SETTINGS.harnessProfiles.current;
}

/** A test's seats run in a terminal holder only when it hands one in. */
function terminalHolderSettingOf(options: TestRootOptions): DaemonConfig["terminalHolder"] {
  if (options.holder === undefined) {
    return "off";
  }
  return "on";
}

/** Present only when the test named a transcript home: an absent part leaves the config's home. */
function transcriptHomePart(dir: AbsolutePath | undefined): Pick<DaemonRootParts, "transcriptHomeDir"> {
  if (dir === undefined) {
    return {};
  }
  return { transcriptHomeDir: dir };
}

/** Present only when the test handed in a logger: an absent part logs to standard error. */
function loggerPart(logger: Logger | undefined): Pick<DaemonRootParts, "logger"> {
  if (logger === undefined) {
    return {};
  }
  return { logger };
}

/**
 * Where the seats run: in the terminal holder a test hands in, unless it hands in a launcher too, and
 * otherwise in this process on the launcher it hands in or the sim backend.
 */
function seatTerminalsPart(
  options: TestRootOptions,
  simLauncher: NonNullable<DaemonRootParts["launcher"]>,
): Pick<DaemonRootParts, "launcher" | "holder"> {
  if (options.holder === undefined) {
    return { launcher: options.launcher ?? simLauncher };
  }
  if (options.launcher === undefined) {
    return { holder: options.holder };
  }
  return { launcher: options.launcher, holder: options.holder };
}

function partsFor(
  options: TestRootOptions,
  storage: TestStorage,
  clock: ManualClock,
  signals: ShutdownSignalsMemory,
): DaemonRootParts {
  const scriptFor = options.scriptFor ?? greetingScript;
  const simLauncher = (): SeatLauncher => createSimBackend({ scriptFor, firstPid: FIRST_SIM_PID });
  return {
    host: { ...platformHost(), service: createHostServiceMemory() },
    clock,
    processObserver: options.processObserver,
    ...seatTerminalsPart(options, simLauncher),
    scopes: options.scopes ?? createSeatScopesMemory({ isCapping: false }),
    groupContainment: createGroupContainmentMemory(),
    storage: rootStorageFor(storage),
    signals,
    userManager: options.userManager ?? createUserManagerMemory(),
    bootId: options.bootId ?? "test-boot",
    ...transcriptHomePart(options.transcriptHomeDir),
    ...(options.extensions !== undefined && { extensions: options.extensions }),
    attemptLimits: options.attemptLimits,
    ...(options.taskSignalStallMs !== undefined && { taskSignalStallMs: options.taskSignalStallMs }),
    ...(options.inboxListener !== undefined && { inboxListener: options.inboxListener }),
    ...loggerPart(options.logger),
  };
}

function testRootOf(
  root: DaemonRoot,
  config: DaemonConfig,
  clock: ManualClock,
  signals: ShutdownSignalsMemory,
): TestRoot {
  return {
    // The root's own run, deadline, unfinished steps and disposal.
    ...root,
    config,
    clock,
    signals,
    readHostToken: async () => (await Bun.file(config.hostTokenPath).text()).trim(),
    readRoleToken: async (role: string): Promise<string> =>
      (await Bun.file(joinPath(config.rootDir, `${roleNameOf(role)}.token`)).text()).trim(),
  };
}

/**
 * The daemon under test: the same graph the daemon root builds, with the edges a test must own
 * swapped or exposed. `run` is the daemon's life; most tests start it, drive the socket, raise
 * a signal and await the exit code.
 */
export interface TestRoot extends EndingRoot {
  readonly config: DaemonConfig;
  readonly clock: ManualClock;
  readonly signals: ShutdownSignalsMemory;
  run(): Promise<DaemonExitCode>;
  /** This run's host token, read from its file as a host client would. Call once the socket answers. */
  readHostToken(): Promise<string>;
  /** This run's token for a configured role, read from `<root>/<role>.token` as its client would. */
  readRoleToken(role: string): Promise<string>;
}

export interface TestRootOptions extends Pick<DaemonConfig, "pasteConfirmWindowMs"> {
  readonly processObserver?: DaemonRootParts["processObserver"];
  readonly maxSeats?: number | undefined;
  /** Starting wall and monotonic time for a test; defaults to zero. */
  readonly clockStartMs?: number;
  /** The most changes of activity kept per seat, as `SEATD_ACTIVITY_HISTORY_ENTRIES` sets it. Absent, the default. */
  readonly activityHistoryEntries?: number;
  /** Legacy trust-policy fixtures opt in to the profile allowlist. */
  readonly execPolicy?: "any" | "profiles";
  readonly bootId?: string;
  /** The daemon's root folder. The caller makes it (a temp dir) and removes it. */
  readonly rootDir: AbsolutePath;
  /** The script each sim seat plays. Default: one greeting turn, then it stays alive. */
  scriptFor?(spec: ProcessSpec): SimScript;
  /**
   * The seat launcher to run instead of the sim backend: the replay backend over a cast, or the
   * real bun-terminal adapter. The no-tells differential builds one root per backend this way.
   */
  readonly launcher?: DaemonRootParts["launcher"];
  /**
   * The terminal holder the seats run in, as a memory holder two roots over one folder share, so the
   * second takes over the seats the first handed on. Absent, the seats run in this process.
   */
  readonly holder?: DaemonRootParts["holder"];
  /** The scopes seats run under: by default memory ones that cap nothing; a test may pass ones whose scan it holds. */
  readonly scopes?: DaemonRootParts["scopes"];
  /**
   * `memory` keeps every repository in process. `sqlite-in-memory` runs the real schema on
   * `:memory:`. `sqlite-file` keeps `seatd.db` in the root folder, so a second root over the
   * same folder recovers what the first left behind.
   */
  readonly storage?: TestStorage;
  /**
   * Where provider executables are resolved, ahead of the trusted system directories. A test
   * drops an empty file named for an allowlisted harness here, so a spawn resolves without a real one.
   */
  readonly providerBinDir?: AbsolutePath;
  /**
   * Where the transcript lookup reads the harnesses' transcript folders from. Absent, it is the
   * root's own home (`testHomeOf`), where nothing exists, so every delivery is unverifiable. A test
   * that wants a confirmed delivery makes a folder, writes the harness's transcript under it, and
   * names it here.
   */
  readonly transcriptHomeDir?: AbsolutePath;
  /**
   * The harness profiles the environment adds, as the JSON `SEATD_HARNESS_PROFILES` carries
   * (16-provider-profiles.md section 3). Absent, only the built-in profiles and the root's profiles
   * file, `harness-profiles.json`, which a test writes into its root folder, add any.
   */
  readonly harnessProfiles?: string;
  /**
   * Whether a graceful drain's conversations resume at the next start, as `SEATD_RESUME_AFTER_DRAIN` sets it. The
   * product's own default, `off`: a spec of the resume asks for `on`.
   */
  readonly resumeAfterDrain?: DaemonConfig["resumeAfterDrain"] | undefined;
  /** Where the daemon's log lines go, as a memory logger a test reads. Absent, standard error. */
  readonly logger?: Logger | undefined;
  /** The user manager the daemon asks at its stop, as a memory one a test stops. Absent, one that never stops. */
  readonly userManager?: UserManager | undefined;
  /**
   * The screen library path configuration names, as `SEATD_SCREEN_ENGINE_LIBRARY` carries it.
   * Absent, the source tree's build is opened.
   */
  readonly screenEngineLibrary?: string;
  /** The client roles configured, as `SEATD_ROLES` names them. Absent, there are none. */
  readonly roles?: readonly string[];
  /**
   * The extensions the daemon runs. Default: the compiled extensions. A test hands in a test
   * extension to hold the seam a future extension plugs into (17-evaluation-layer.md section 6).
   */
  readonly extensions?: DaemonRootParts["extensions"];
  readonly attemptLimits?: DaemonRootParts["attemptLimits"];
  readonly taskSignalStallMs?: number;
  /** Where each seat's inbox socket is bound. */
  readonly inboxListener?: DaemonRootParts["inboxListener"];
}

/**
 * Builds the daemon with sim seats, memory scopes, a manual clock and raised-by-hand signals,
 * over a real socket and the real screen engine (04-dependency-injection.md, the test root).
 * The clock starts at 0 and moves only when the test advances it.
 */
export async function createTestRoot(options: TestRootOptions): Promise<TestRoot> {
  const clock = createManualClock(options.clockStartMs);
  const signals = createShutdownSignalsMemory();
  const storage = options.storage ?? "memory";
  const config = configFor(options, storage, harnessCatalogOf(options.harnessProfiles));
  return testRootOf(
    await createDaemonRoot(config, partsFor(options, storage, clock, signals)),
    config,
    clock,
    signals,
  );
}
