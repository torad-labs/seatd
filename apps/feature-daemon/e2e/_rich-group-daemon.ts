import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import { findLegacyProof } from "#adapters/host-files/root-folder.adapter.ts";
import { createSimBackend, type SimScript } from "#adapters/sim-backend/sim-backend.adapter.ts";
import { sliceOfGroup } from "#adapters/systemd/group-slice-name.ts";
import { createCgroupScopeUsage } from "#adapters/systemd/scope-usage.adapter.ts";
import { type DaemonConfig, loadDaemonConfig } from "#composition/daemon-config.ts";
import { createDaemonRoot, type DaemonRoot } from "#composition/daemon-root.ts";
import { platformHost } from "#composition/platform.ts";
import { createShutdownSignalsMemory } from "#features/daemon/shutdown-signals.memory.ts";
import { createUserManagerMemory } from "#features/daemon/user-manager.memory.ts";
import { createGroupContainmentMemory } from "#features/groups/group-containment.memory.ts";
import type { GroupContainment, GroupReading } from "#features/groups/group-containment.port.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { createSeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatCaps } from "#kernel/seat-caps.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import { tryHandshake } from "./_host-ready.ts";
import { scopesEndingSeats } from "./_scopes-ending-seats.ts";
import { makeFolders, newScratchFolder, removeFolder } from "./_scratch-folder.ts";

/*
 * A private daemon for the group views, built in this process as the daemon's entry builds it, with the systemd and
 * cgroup edge swapped for the repo's fakes: groups kept in memory (group-containment.memory.ts), named as their slices, with what a
 * slice's cgroup files would say it uses laid over its readings, and seat scopes kept in memory. A seat scope's own
 * cgroup files, and the leader's `/proc/<pid>/cgroup` that names it, are laid in a folder of the test's, which the
 * daemon's real scope reader reads in place of `/proc` and `/sys/fs/cgroup`. No user slice or scope is made, read or
 * capped, and the seats are the sim backend's.
 */

const HOST_MEMORY_BYTES = 68_719_476_736;
const FIRST_SIM_PID = 900_000;
const STOP_TIMEOUT_MS = 10_000;
const READY = new TextEncoder().encode("sim seat ready\r\n");
/** The extra argument that makes a sim seat exit, with code 0, at the first turn it plays. */
const EXITS_AT_FIRST_TURN = "exit";
/** How long seat usage waits for a leader to enter its scope here: long enough for a test to move one in. */
const SCOPE_ENTRY_WAIT_MS = 1500;
/** How long a boot waits for the daemon to answer, on a host loaded near 150, and how often it asks. */
const BOOT_TIMEOUT_MS = 30_000;
const BOOT_POLL_MS = 50;

function groupNamed(raw: string): SeatGroup {
  const group = parseSeatGroup(raw);
  if (!group.ok) {
    throw new Error(`group ${raw} is refused: ${group.error}`);
  }
  return group.value;
}

/** A reading with the use laid over it, as a running slice with that use would be read. */
function withUse(
  reading: Result<GroupReading, string>,
  use: SliceUse | undefined,
): Result<GroupReading, string> {
  if (!reading.ok || use === undefined) {
    return reading;
  }
  return {
    ok: true,
    value: { ...reading.value, ...use, isActive: true, cpuUsec: use.cpuUserUsec + use.cpuSystemUsec },
  };
}

/** The daemon's settings, as its entry reads them for a private root and home. */
function configIn(folders: {
  readonly root: string;
  readonly home: string;
  readonly work: string;
}): DaemonConfig {
  return loadDaemonConfig({
    env: Object.fromEntries([
      ["HOME", folders.home],
      ["SEATD_ROOT", folders.root],
      ["SEATD_TERMINAL_HOLDER", "off"],
      ["PATH", Bun.env.PATH ?? "/usr/bin:/bin"],
    ]),
    pid: process.pid,
    cwd: folders.work,
    execPath: process.execPath,
    hostMemoryBytes: HOST_MEMORY_BYTES,
    findLegacyProof,
    findUserRuntimeDir: () => undefined,
  });
}

/** Where a seat's scope sits in the fake cgroup tree: under its group's slice, or directly under `app-seatd.slice`. */
function scopePathOf(scope: string, group: string | undefined): string {
  const fleetSlice = "/user.slice/user-1000.slice/user@1000.service/app.slice/app-seatd.slice";
  if (group === undefined) {
    return `${fleetSlice}/${scope}`;
  }
  return `${fleetSlice}/app-seatd-${group}.slice/${scope}`;
}

/** What a sim seat plays: the ready line, and an exit with it when its arguments ask for one. */
function simScriptOf(spec: ProcessSpec): SimScript {
  let exitCode: number | undefined;
  if (spec.args.includes(EXITS_AT_FIRST_TURN)) {
    exitCode = 0;
  }
  return { turns: [{ output: READY, exitCode }] };
}

/** Lays the scope's cgroup files and the leader's record of it, as the kernel would show them. */
async function layScopeFiles(dir: string, scope: ScopeFiles): Promise<void> {
  const path = scopePathOf(scope.scope, scope.group);
  const folder = `${dir}/cgroup${path}`;
  const leader = `${dir}/proc/${scope.pid}`;
  await makeFolders([leader, folder]);
  const cpu = `usage_usec ${scope.cpuUserUsec + scope.cpuSystemUsec}\nuser_usec ${scope.cpuUserUsec}\nsystem_usec ${scope.cpuSystemUsec}\nnr_periods 0\n`;
  await Promise.all([
    Bun.write(`${leader}/cgroup`, `0::${path}\n`),
    Bun.write(`${folder}/memory.current`, `${scope.memoryBytes}\n`),
    Bun.write(`${folder}/cpu.stat`, cpu),
    Bun.write(`${folder}/pids.current`, `${scope.tasks}\n`),
    Bun.write(`${folder}/memory.high`, `${scope.memoryHigh ?? "max"}\n`),
    Bun.write(`${folder}/memory.max`, `${scope.memoryMax ?? "max"}\n`),
  ]);
}

/** The memory groups, named as their slices, each reading carrying the use a test gave its group. */
function slicesWithUse(
  slices: ReturnType<typeof createGroupContainmentMemory>,
  uses: ReadonlyMap<SeatGroup, SliceUse>,
): GroupContainment {
  return {
    nameOf: sliceOfGroup,
    setCaps: (group: SeatGroup, caps: SeatCaps): Promise<Result<void, string>> => slices.setCaps(group, caps),
    read: async (group: SeatGroup): Promise<Result<GroupReading, string>> =>
      withUse(await slices.read(group), uses.get(group)),
  };
}

/** The fakes the daemon runs on, which the test reaches into, and the folder it runs in. */
interface Edges {
  readonly dir: string;
  readonly folders: { readonly root: string; readonly home: string; readonly work: string };
  readonly slices: ReturnType<typeof createGroupContainmentMemory>;
  readonly uses: Map<SeatGroup, SliceUse>;
  readonly scopes: ReturnType<typeof createSeatScopesMemory>;
  readonly signals: ReturnType<typeof createShutdownSignalsMemory>;
}

/** The daemon as a test drives it: the running root, and its fakes. */
function handleOf(daemon: DaemonRoot, edges: Edges): GroupDaemon {
  const { slices, uses, scopes, signals } = edges;
  const exited = daemon.run();
  return {
    ...edges.folders,
    setCaps: async (group: string, caps: SeatCaps): Promise<void> => {
      const set = await slices.setCaps(groupNamed(group), caps);
      if (!set.ok) {
        throw new Error(`the fake refused caps for ${group}: ${set.error}`);
      }
    },
    use: (group: string, use: SliceUse): void => {
      uses.set(groupNamed(group), use);
    },
    place: (scope: string, group: string): void => slices.place(scope, groupNamed(group)),
    layScope: (scope: ScopeFiles): Promise<void> => layScopeFiles(edges.dir, scope),
    scopeOf: (seat: string): string => {
      const scope = scopes.running.find((running) => running.startsWith(`seatd-spawn-${seat}-`));
      if (scope === undefined) {
        throw new Error(`no scope was started for ${seat}: ${JSON.stringify(scopes.running)}`);
      }
      return scope;
    },
    close: async (): Promise<void> => {
      signals.raise("SIGTERM");
      await Promise.race([exited, Bun.sleep(STOP_TIMEOUT_MS)]);
      await daemon[Symbol.asyncDispose]();
      await removeFolder(edges.dir);
    },
  };
}

/**
 * Waits until the daemon answers a host handshake. Its run binds the socket and publishes the token on its own
 * schedule, about 60 ms after the boot here, and a CLI started at once asks after about 130 ms: under load that margin
 * goes, and a request that comes first is refused with NO_TOKEN.
 */
async function untilAnswering(config: DaemonConfig): Promise<void> {
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    const link = await tryHandshake(config);
    if (link !== undefined) {
      link.host.close();
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`the group daemon in ${config.socketPath} did not answer in ${BOOT_TIMEOUT_MS} ms`);
    }
    await Bun.sleep(BOOT_POLL_MS);
  }
}

/** Boots the daemon over a fresh folder under /tmp, and answers it once it answers. */
export async function bootGroupDaemon(): Promise<GroupDaemon> {
  const dir = await newScratchFolder("rich-cli-groups-e2e-");
  const folders = { root: `${dir}/root`, home: `${dir}/home`, work: `${dir}/work` };
  await Promise.all([makeFolders([folders.root], "700"), makeFolders([folders.home, folders.work])]);
  const config = configIn(folders);
  const edges: Edges = {
    dir,
    folders,
    slices: createGroupContainmentMemory(),
    uses: new Map(),
    scopes: createSeatScopesMemory({ isCapping: true }),
    signals: createShutdownSignalsMemory(),
  };
  const seats = scopesEndingSeats(
    edges.scopes,
    createSimBackend({ scriptFor: simScriptOf, firstPid: FIRST_SIM_PID }),
  );
  const daemon = handleOf(
    await createDaemonRoot(config, {
      host: { ...platformHost(), service: createHostServiceMemory() },
      groupContainment: slicesWithUse(edges.slices, edges.uses),
      scopeUsage: createCgroupScopeUsage({
        procRoot: `${dir}/proc`,
        cgroupRoot: `${dir}/cgroup`,
        entryWaitMs: SCOPE_ENTRY_WAIT_MS,
      }),
      scopes: seats.scopes,
      launcher: () => seats.launcher,
      userManager: createUserManagerMemory(),
      signals: edges.signals,
      storage: "memory",
      logger: createMemoryLogger(),
    }),
    edges,
  );
  try {
    await untilAnswering(config);
  } catch (error) {
    await daemon.close();
    throw error;
  }
  return daemon;
}

/** What a running slice's cgroup files would say it uses. */
export interface SliceUse {
  readonly memoryBytes: number;
  readonly tasks: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
}

/** What a seat scope's cgroup files hold, the leader whose record names the scope, and the group whose slice holds it. */
export interface ScopeFiles extends SliceUse {
  readonly scope: string;
  readonly pid: number;
  readonly group?: string;
  /** In bytes; absent, the file holds `max`. */
  readonly memoryHigh?: number;
  readonly memoryMax?: number;
}

export interface GroupDaemon {
  readonly root: string;
  readonly home: string;
  readonly work: string;
  /** Sets caps on a group's slice, as `systemctl set-property` would. */
  setCaps(group: string, caps: SeatCaps): Promise<void>;
  /** What the group's slice uses from now on; the slice reads as running. */
  use(group: string, use: SliceUse): void;
  /** Starts a scope in a group's slice, as `systemd-run --slice` would. */
  place(scope: string, group: string): void;
  /** The scope the daemon started a seat in. */
  scopeOf(seat: string): string;
  /** Lays a seat scope's cgroup files, which `seatUsage` reads. */
  layScope(scope: ScopeFiles): Promise<void>;
  close(): Promise<void>;
}

export { EXITS_AT_FIRST_TURN };
