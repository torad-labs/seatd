import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { DiskFlush } from "../adapters/host-files/durable-files.adapter.ts";
import {
  managedMarker,
  notAnInstall,
  notWritable,
  type OwnInstall,
  ownInstall,
  sweepStaging,
} from "../adapters/host-files/install-folder.adapter.ts";
import { type Recovered, recoverSwap } from "../adapters/host-files/swap-recovery.adapter.ts";
import { takeUpgradeLock, type UpgradeLock } from "../adapters/sqlite/upgrade-lock.sqlite.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { builtPlatform, diskFlush, processFacts, releasePlatform } from "../composition/platform.ts";
import { UpgradeDatabases } from "./daemon-database.service.ts";
import { managedByOf, managedRefusal } from "./managed-install.policy.ts";
import { libraryNameOf } from "./release-assets.policy.ts";
import { fromInstall, upgradeRefusal } from "./release-install.service.ts";
import { daemonUnitRoots } from "./unit-restarts.service.ts";

/*
 * The folder `seatd upgrade` would change and what it must hold first: an installed release no other program manages,
 * its lock, so one run changes it at a time, and a settled journal from any run before.
 */

/**
 * What a test points elsewhere: the installed folder, the machine's archive platform and the one this build is of (the
 * machine's unless given), and the host's processes and disk.
 */
interface InstallHost {
  readonly install?: OwnInstall | undefined;
  readonly platform?: string | undefined;
  readonly builtPlatform?: string | undefined;
  readonly processes?: ProcessFacts | undefined;
  readonly disk?: DiskFlush | undefined;
  readonly systemdBooted?: string | undefined;
  readonly systemctlFolders?: readonly string[] | undefined;
}

/**
 * An installed release this run may change: its folder and executable, its archives' platform, the host's processes,
 * where the daemons' databases are read, and how a write is made to reach its disk.
 */
interface Installed {
  readonly install: OwnInstall;
  readonly platform: string;
  /** The platform this build is of: another than `platform` for an Intel build on Apple silicon. */
  readonly builtPlatform: string;
  readonly processes: ProcessFacts | undefined;
  readonly disk: DiskFlush | undefined;
  /** Where systemctl is looked for, to read the root the daemon's unit names; undefined for the PATH's folders. */
  readonly systemdBooted: string | undefined;
  readonly systemctlFolders: readonly string[] | undefined;
}

/**
 * The installed release this run may change, or why there is none: not an installed release (a lone `seatd`, a run
 * from source), no release for this platform, or a folder another program manages.
 */
function installedOf(host: InstallHost): Result<Installed, CliFailure> {
  let install = ownInstall();
  if (host.install !== undefined) {
    install = ok(host.install);
  }
  if (!install.ok) {
    return { ok: false, error: upgradeRefusal("NOT_INSTALLED", { reason: install.error }) };
  }
  const platform = host.platform ?? releasePlatform();
  if (platform === undefined) {
    return {
      ok: false,
      error: upgradeRefusal("UNSUPPORTED_PLATFORM", {
        reason: "no seatd release is built for this platform",
      }),
    };
  }
  const notInstall = notAnInstall(install.value, libraryNameOf(platform));
  if (notInstall !== undefined) {
    return { ok: false, error: fromInstall(notInstall) };
  }
  const marker = managedMarker(install.value.folder);
  if (marker !== undefined) {
    let said: string | undefined;
    if (marker.kind === "text") {
      ({ text: said } = marker);
    }
    return { ok: false, error: upgradeRefusal("MANAGED_INSTALL", managedRefusal(managedByOf(said))) };
  }
  return ok({
    install: install.value,
    platform,
    builtPlatform: host.builtPlatform ?? host.platform ?? builtPlatform() ?? platform,
    processes: host.processes ?? processFacts(),
    disk: host.disk ?? diskFlush(),
    systemdBooted: host.systemdBooted,
    systemctlFolders: host.systemctlFolders,
  });
}

/** The database a change to `installed` must not strand, as read now (daemon-database.service.ts). */
function databasesOf(
  installed: Installed,
  where: { readonly rootFlag: string | undefined; readonly env: Environment },
): UpgradeDatabases {
  return new UpgradeDatabases({
    rootFlag: where.rootFlag,
    env: where.env,
    processes: installed.processes,
    unitRoots: (isFinal: boolean) =>
      daemonUnitRoots({
        isFinal,
        env: where.env,
        systemctlFolders: installed.systemctlFolders,
        systemdBooted: installed.systemdBooted,
      }),
  });
}

/** Delay between lock attempts. Never keep a SQLite handle open during this pause. */
const NEXT_WRITER_MS = 200;

/** Wait outside SQLite. The lock holder alone can inspect a half-completed swap. */
async function lockOf(folder: string, waiting: () => void): Promise<Result<UpgradeLock, CliFailure>> {
  const cannot = notWritable(folder);
  if (cannot !== undefined) {
    return { ok: false, error: fromInstall(cannot) };
  }
  return await acquireWriter(folder, waiting);
}

async function acquireWriter(folder: string, waiting?: () => void): Promise<Result<UpgradeLock, CliFailure>> {
  const lock = takeUpgradeLock(folder);
  if (lock.ok) {
    return lock;
  }
  if (lock.error.kind === "unavailable") {
    return {
      ok: false,
      error: upgradeRefusal("INSTALL_FAILED", { reason: `${folder} cannot be locked: ${lock.error.reason}` }),
    };
  }
  waiting?.();
  await Bun.sleep(NEXT_WRITER_MS);
  return await acquireWriter(folder);
}

/**
 * Under the lock: a change an earlier run left half done is settled, back or forward as the database read now allows,
 * and the private folders it left are removed.
 */
async function settleEarlier(
  installed: Installed,
  where: { readonly rootFlag: string | undefined; readonly env: Environment },
): Promise<Result<Recovered | undefined, CliFailure>> {
  const { folder } = installed.install;
  using databases = databasesOf(installed, where);
  const recovered = await recoverSwap(folder, {
    database: async (stage?: "final") => (await databases.read(stage)).state,
    disk: installed.disk,
  });
  if (!recovered.ok) {
    return { ok: false, error: fromInstall(recovered.error) };
  }
  sweepStaging(folder);
  return recovered;
}

/**
 * What an earlier run left, settled for `--check` where it may be: an installed folder it can write, with no other run
 * in it. Anywhere else nothing is settled, and `--check` still answers.
 */
async function settleForCheck(
  installed: Result<Installed, CliFailure>,
  where: { readonly rootFlag: string | undefined; readonly env: Environment },
): Promise<Result<Recovered | undefined, CliFailure>> {
  if (!installed.ok || notWritable(installed.value.install.folder) !== undefined) {
    return ok(undefined);
  }
  const lock = takeUpgradeLock(installed.value.install.folder);
  if (!lock.ok) {
    return ok(undefined);
  }
  try {
    return await settleEarlier(installed.value, where);
  } finally {
    lock.value.release();
  }
}

export type { Installed, InstallHost };
export { databasesOf, installedOf, lockOf, settleEarlier, settleForCheck };
