import { placeRoot } from "@seatd/client/root-finder";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import { pathInRoot, ROOT_FILE } from "@seatd/protocol/root-folder";
import { type Recovered, recoverSwap } from "../adapters/host-files/build-swap.adapter.ts";
import {
  managedMarker,
  notAnInstall,
  notWritable,
  type OwnInstall,
  ownInstall,
  sweepStaging,
} from "../adapters/host-files/install-folder.adapter.ts";
import { databaseSchemaAt } from "../adapters/sqlite/database-schema.sqlite.ts";
import { takeUpgradeLock, type UpgradeLock } from "../adapters/sqlite/upgrade-lock.sqlite.ts";
import type { Environment } from "../cli/cli-environment.types.ts";
import { type CliFailure, rootFailureOf } from "../cli/exit-codes.policy.ts";
import { releasePlatform } from "../composition/platform.ts";
import type { DatabaseState } from "./database-guard.policy.ts";
import { managedByOf, managedRefusal } from "./managed-install.policy.ts";
import { libraryNameOf } from "./release-assets.policy.ts";
import { fromInstall, upgradeRefusal } from "./release-install.service.ts";

/*
 * The folder `seatd upgrade` would change and what it must hold first: an installed release no other program manages,
 * its lock, so one run changes it at a time, a settled journal from any run before, and the database its daemon opens.
 */

/** What a test points elsewhere: the installed folder and the archive platform. */
interface InstallHost {
  readonly install?: OwnInstall | undefined;
  readonly platform?: string | undefined;
}

/** An installed release this run may change: its folder and executable, and its archives' platform. */
interface Installed {
  readonly install: OwnInstall;
  readonly platform: string;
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
  return ok({ install: install.value, platform });
}

/** The database the daemon of this root opens, as read now, and its path. */
async function databaseOf(where: {
  readonly rootFlag: string | undefined;
  readonly env: Environment;
}): Promise<{ readonly state: DatabaseState; readonly path: string }> {
  const root = await placeRoot({ rootFlag: where.rootFlag, env: where.env });
  if (!root.ok) {
    return {
      state: { kind: "unreadable", reason: rootFailureOf(root.error).reason },
      path: ROOT_FILE.database,
    };
  }
  const path = pathInRoot(root.value, ROOT_FILE.database);
  return { state: await databaseSchemaAt(path), path };
}

/** The folder's upgrade lock, or why this run may not change it now: it cannot be written, or another run holds it. */
function lockOf(folder: string): Result<UpgradeLock, CliFailure> {
  const cannot = notWritable(folder);
  if (cannot !== undefined) {
    return { ok: false, error: fromInstall(cannot) };
  }
  const lock = takeUpgradeLock(folder);
  if (lock.ok) {
    return lock;
  }
  if (lock.error.kind === "held") {
    return {
      ok: false,
      error: upgradeRefusal("UPGRADE_RUNNING", {
        reason: `another seatd upgrade is changing ${folder}; nothing was changed`,
        hint: "run it again once that one has finished",
      }),
    };
  }
  return {
    ok: false,
    error: upgradeRefusal("INSTALL_FAILED", { reason: `${folder} cannot be locked: ${lock.error.reason}` }),
  };
}

/** Under the lock: a change an earlier run left half done is settled, and the private folders it left are removed. */
function settleEarlier(folder: string): Result<Recovered | undefined, CliFailure> {
  const recovered = recoverSwap(folder);
  if (!recovered.ok) {
    return { ok: false, error: fromInstall(recovered.error) };
  }
  sweepStaging(folder);
  return recovered;
}

export type { Installed, InstallHost };
export { databaseOf, installedOf, lockOf, settleEarlier };
