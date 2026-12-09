import { ok, type Result } from "@seatd/protocol/protocol-result";
import { JOURNAL_FILE, type Recovered } from "../adapters/host-files/build-swap.adapter.ts";
import {
  closeStaging,
  notWritable,
  type OwnInstall,
  openStaging,
  PREVIOUS_FOLDER,
} from "../adapters/host-files/install-folder.adapter.ts";
import { takeUpgradeLock } from "../adapters/sqlite/upgrade-lock.sqlite.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { type ReportContext, reportFailure, reportSuccess } from "../cli/report.service.ts";
import type { UpgradeCommand, UpgradeMode } from "../cli/upgrade-command.policy.ts";
import {
  databaseOf,
  type Installed,
  installedOf,
  lockOf,
  settleEarlier,
} from "../upgrade/installed-folder.service.ts";
import { MULTICALL_NAME } from "../upgrade/release-assets.policy.ts";
import {
  type ChangeSite,
  fromInstall,
  installRelease,
  latestVersion,
  restorePrevious,
} from "../upgrade/release-install.service.ts";
import { compareReleaseVersions, parseReleaseVersion } from "../upgrade/release-version.policy.ts";
import type { SwapName } from "../upgrade/swap-journal.policy.ts";
import { finishChange } from "../upgrade/upgrade-finish.service.ts";
import {
  checkBlock,
  checkWire,
  recoveredBlock,
  recoveredWire,
  unchangedBlock,
} from "../views/upgrade-view.policy.ts";

/*
 * `seatd upgrade`: moves the installed seatd to a published release, or back to the build it replaced, while seats
 * keep running. Only an installed release is changed, never one another program manages, and one run at a time per
 * folder; each run first settles a change an earlier run left half done. The holder is never restarted: it holds every
 * seat's terminal, so it keeps the build it started with until its owner chooses to restart it.
 */

/** What a test points elsewhere: the installed folder, the archive platform and where systemctl is. */
interface UpgradeHost {
  readonly install?: OwnInstall | undefined;
  readonly platform?: string | undefined;
  readonly systemctlFolders?: readonly string[] | undefined;
}

interface UpgradeContext {
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  readonly report: ReportContext;
  readonly host?: UpgradeHost | undefined;
}

/** Why nothing needs doing to move to `target`, or undefined when it is a change; a rollback names none and always is. */
function reasonToStay(mode: UpgradeMode, target: string | undefined): string | undefined {
  const current = parseReleaseVersion(CLI_VERSION);
  const wanted = parseReleaseVersion(target ?? "");
  if (current === undefined || wanted === undefined) {
    return undefined;
  }
  const order = compareReleaseVersions(wanted, current);
  if (order === 0) {
    return `seatd ${CLI_VERSION} is installed already`;
  }
  if (order < 0 && mode.kind === "latest") {
    return `seatd ${CLI_VERSION} is newer than the latest release, ${target}; --to ${target} moves to it`;
  }
  return undefined;
}

/** `--check`: the current version, the latest, and whether the latest is newer. Nothing is downloaded but the answer. */
async function checkCommand(context: UpgradeContext): Promise<number> {
  const installed = installedOf(context.host ?? {});
  const latest = await latestVersion(context.environment.env);
  if (!latest.ok) {
    return reportFailure(context.report, { failure: latest.error });
  }
  const current = parseReleaseVersion(CLI_VERSION);
  const target = parseReleaseVersion(latest.value);
  const isNewer =
    current !== undefined && target !== undefined && compareReleaseVersions(target, current) > 0;
  const check = { current: CLI_VERSION, latest: latest.value, isNewer };
  if (!installed.ok && installed.error.error === "MANAGED_INSTALL") {
    return reportFailure(context.report, { failure: installed.error, result: checkWire(check) });
  }
  let recovered: Recovered | undefined;
  if (installed.ok && notWritable(installed.value.install.folder) === undefined) {
    const lock = takeUpgradeLock(installed.value.install.folder);
    if (lock.ok) {
      try {
        const settled = settleEarlier(installed.value.install.folder);
        if (!settled.ok) {
          return reportFailure(context.report, { failure: settled.error });
        }
        recovered = settled.value;
      } finally {
        lock.value.release();
      }
    }
  }
  const look = context.report.looks.out;
  return reportSuccess(context.report, {
    wire: { ...checkWire(check), recovered: recoveredWire(recovered) },
    out: [...recoveredBlock(recovered, look), ...checkBlock(check, look)],
    err: [],
  });
}

/** The version a change moves to: the one named, the latest, or undefined for the kept build of a rollback. */
async function targetOf(
  mode: UpgradeMode,
  context: UpgradeContext,
): Promise<Result<string | undefined, CliFailure>> {
  if (mode.kind === "to") {
    return ok(mode.version);
  }
  if (mode.kind === "latest") {
    return await latestVersion(context.environment.env);
  }
  return ok(undefined);
}

/** Replaces the build from a private folder, removed afterwards unless a journal still needs it; or why not. */
async function replaceBuild(input: {
  readonly installed: Installed;
  readonly target: string | undefined;
  readonly context: UpgradeContext;
}): Promise<Result<{ readonly to: string; readonly replaced: readonly SwapName[] }, CliFailure>> {
  const { install, platform } = input.installed;
  const staging = openStaging(install.folder);
  if (!staging.ok) {
    return { ok: false, error: fromInstall(staging.error) };
  }
  const database = await databaseOf({ rootFlag: input.context.rootFlag, env: input.context.environment.env });
  const site: ChangeSite = {
    platform,
    staging: staging.value,
    env: input.context.environment.env,
    database: database.state,
    databasePath: database.path,
  };
  try {
    if (input.target === undefined) {
      return await restorePrevious(install, { from: CLI_VERSION, site });
    }
    const replaced = await installRelease(install, { version: input.target, from: CLI_VERSION, site });
    if (!replaced.ok) {
      return replaced;
    }
    return ok({ to: input.target, replaced: replaced.value });
  } finally {
    // A swap cut off part way keeps its folder for the next run, which its journal names; any other is removed.
    if (!(await Bun.file(`${install.folder}/${JOURNAL_FILE}`).exists())) {
      closeStaging(staging.value);
    }
  }
}

/** Under the lock: settle what an earlier run left, then move the install and report it. */
async function changeLocked(
  mode: UpgradeMode,
  installed: Installed,
  context: UpgradeContext,
): Promise<number> {
  const { report } = context;
  const settled = settleEarlier(installed.install.folder);
  if (!settled.ok) {
    return reportFailure(report, { failure: settled.error });
  }
  const recovered = settled.value;
  const target = await targetOf(mode, context);
  if (!target.ok) {
    return reportFailure(report, { failure: target.error });
  }
  const stay = reasonToStay(mode, target.value);
  if (stay !== undefined) {
    return reportSuccess(report, {
      wire: {
        changed: false,
        current: CLI_VERSION,
        target: target.value ?? null,
        reason: stay,
        recovered: recoveredWire(recovered),
      },
      out: [
        ...recoveredBlock(recovered, report.looks.out),
        ...unchangedBlock({ reason: stay, look: report.looks.out }),
      ],
      err: [],
    });
  }
  const changed = await replaceBuild({ installed, target: target.value, context });
  if (!changed.ok) {
    return reportFailure(report, { failure: changed.error });
  }
  const { folder } = installed.install;
  let kind: "upgraded" | "rolledBack" = "upgraded";
  if (mode.kind === "rollback") {
    kind = "rolledBack";
  }
  return await finishChange(
    {
      kind,
      from: CLI_VERSION,
      to: changed.value.to,
      folder,
      previous: `${folder}/${PREVIOUS_FOLDER}`,
      replaced: changed.value.replaced,
      executableName: MULTICALL_NAME,
      recovered,
    },
    {
      env: context.environment.env,
      rootFlag: context.rootFlag,
      report,
      systemctlFolders: context.host?.systemctlFolders,
      database: async () =>
        (await databaseOf({ rootFlag: context.rootFlag, env: context.environment.env })).state,
    },
  );
}

/** Moves the install to the latest release, the one named, or back to its previous build, one run at a time. */
async function changeCommand(mode: UpgradeMode, context: UpgradeContext): Promise<number> {
  const installed = installedOf(context.host ?? {});
  if (!installed.ok) {
    return reportFailure(context.report, { failure: installed.error });
  }
  const lock = lockOf(installed.value.install.folder);
  if (!lock.ok) {
    return reportFailure(context.report, { failure: lock.error });
  }
  try {
    return await changeLocked(mode, installed.value, context);
  } finally {
    lock.value.release();
  }
}

/**
 * `upgrade [--check | --to <version> | --rollback]`. It exits 0 when it replaced the build and every running daemon
 * unit runs it, or found nothing to do; and 4 when it refused, replacing nothing, or replaced the build but a daemon
 * unit did not restart onto it.
 */
async function upgradeCommand(command: UpgradeCommand, context: UpgradeContext): Promise<number> {
  if (command.mode.kind === "check") {
    return await checkCommand(context);
  }
  return await changeCommand(command.mode, context);
}

export type { UpgradeHost };
export { upgradeCommand };
