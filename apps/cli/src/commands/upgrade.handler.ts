import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { DiskFlush } from "../adapters/host-files/durable-files.adapter.ts";
import {
  closeStaging,
  type OwnInstall,
  openStaging,
  PREVIOUS_FOLDER,
} from "../adapters/host-files/install-folder.adapter.ts";
import { type Recovered, versionAfter } from "../adapters/host-files/swap-recovery.adapter.ts";
import { JOURNAL_FILE } from "../adapters/host-files/swap-steps.adapter.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { type ReportContext, reportFailure, reportSuccess } from "../cli/report.service.ts";
import type { UpgradeCommand, UpgradeMode } from "../cli/upgrade-command.policy.ts";
import {
  databasesOf,
  type Installed,
  installedOf,
  lockOf,
  settleEarlier,
  settleForCheck,
} from "../upgrade/installed-folder.service.ts";
import { MULTICALL_NAME } from "../upgrade/release-assets.policy.ts";
import {
  type ChangeSite,
  fromInstall,
  installRelease,
  latestVersion,
  restorePrevious,
  upgradeRefusal,
} from "../upgrade/release-install.service.ts";
import { compareReleaseVersions, parseReleaseVersion } from "../upgrade/release-version.policy.ts";
import { moveOf, reasonToStay } from "../upgrade/stay-reason.policy.ts";
import type { Placed } from "../upgrade/swap-journal.policy.ts";
import { finishChange } from "../upgrade/upgrade-finish.service.ts";
import {
  checkBlock,
  checkWire,
  noticeBlock,
  type PlatformMove,
  recoveredBlock,
  recoveredWire,
  unchangedBlock,
} from "../views/upgrade-view.policy.ts";

/*
 * `seatd upgrade`: moves the installed seatd to a published release, or back to the build it replaced, while seats
 * keep running. Only an installed release is changed, never one another program manages, and one run at a time per
 * folder; each run first settles a change an earlier run left half done, and a run that settled one stops there, as
 * the seatd running it may no longer be the folder's build. The holder is never restarted: it holds every seat's
 * terminal, so it keeps the build it started with until its owner chooses to restart it.
 */

/**
 * What a test points elsewhere: the installed folder, the machine's archive platform and the one this build is of,
 * where systemctl is and what says systemd booted, and the host's processes and disk.
 */
interface UpgradeHost {
  readonly install?: OwnInstall | undefined;
  readonly platform?: string | undefined;
  readonly builtPlatform?: string | undefined;
  readonly systemctlFolders?: readonly string[] | undefined;
  readonly systemdBooted?: string | undefined;
  readonly processes?: ProcessFacts | undefined;
  readonly disk?: DiskFlush | undefined;
}

interface UpgradeContext {
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  readonly report: ReportContext;
  readonly host?: UpgradeHost | undefined;
}

/** `--check`: the current version, the latest, and whether the latest is newer. Nothing is downloaded but the answer. */
async function checkCommand(context: UpgradeContext): Promise<number> {
  const installed = installedOf(context.host ?? {});
  const latest = await latestVersion(context.environment.env);
  if (!latest.ok) {
    return reportFailure(context.report, { failure: latest.error });
  }
  const settled = await settleForCheck(installed, {
    rootFlag: context.rootFlag,
    env: context.environment.env,
  });
  if (!settled.ok) {
    return reportFailure(context.report, { failure: settled.error });
  }
  const recovered = settled.value;
  let currentText = CLI_VERSION;
  if (recovered !== undefined) {
    currentText = versionAfter(recovered);
  }
  const current = parseReleaseVersion(currentText);
  const target = parseReleaseVersion(latest.value);
  const isNewer =
    current !== undefined && target !== undefined && compareReleaseVersions(target, current) > 0;
  let move: PlatformMove | undefined;
  if (installed.ok && recovered === undefined) {
    move = moveOf(installed.value);
  }
  const check = { current: currentText, latest: latest.value, isNewer, move };
  if (!installed.ok && installed.error.error === "MANAGED_INSTALL") {
    return reportFailure(context.report, { failure: installed.error, result: checkWire(check) });
  }
  const look = context.report.looks.out;
  let notice: string | undefined;
  if (installed.ok) {
    notice = installed.value.disk?.notice();
  }
  let wire: JsonObject = { ...checkWire(check), recovered: recoveredWire(recovered) };
  if (notice !== undefined) {
    wire = { ...wire, notice };
  }
  return reportSuccess(context.report, {
    wire,
    out: [...recoveredBlock(recovered, look), ...noticeBlock(notice, look), ...checkBlock(check, look)],
    err: [],
  });
}

/**
 * A run that settled an earlier cut-off change stops there: exit 4, saying what it settled and the version the folder
 * now holds, and what is left to do. It does not go on to the change asked for, as the seatd running it may no longer
 * be the folder's build.
 */
function settledInstead(
  recovered: Recovered,
  input: { readonly folder: string; readonly report: ReportContext; readonly notice: string | undefined },
): number {
  const now = versionAfter(recovered);
  let did = "undid";
  let hint =
    "a daemon started while the change was cut off may run the other build, and systemctl --user restart seatd puts it on this one; run seatd upgrade again for the change asked";
  if (recovered.kind === "finished") {
    did = "finished";
    hint = `seatd ${recovered.to} is in place, and no service was restarted onto it: systemctl --user restart seatd (then seatd-agy-mirror, seatd-web and seatd-workflows where they run); run seatd upgrade again if this is not the change asked`;
  }
  return reportFailure(input.report, {
    failure: upgradeRefusal("EARLIER_UPGRADE_SETTLED", {
      reason: `an earlier seatd upgrade from ${recovered.from} to ${recovered.to} was cut off, and this run ${did} it; ${input.folder} holds seatd ${now}, and nothing else was changed`,
      hint,
    }),
    result: {
      changed: false,
      current: now,
      folder: input.folder,
      recovered: recoveredWire(recovered),
      notice: input.notice ?? null,
    },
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
  readonly shouldAbandonLegacyWorkflows: boolean;
  readonly context: UpgradeContext;
}): Promise<Result<Placed, CliFailure>> {
  const { install, platform, disk } = input.installed;
  const staging = openStaging(install.folder);
  if (!staging.ok) {
    return { ok: false, error: fromInstall(staging.error) };
  }
  const { rootFlag } = input.context;
  const { env } = input.context.environment;
  using databases = databasesOf(input.installed, { rootFlag, env });
  const site: ChangeSite = {
    platform,
    staging: staging.value,
    env,
    disk,
    ...(input.shouldAbandonLegacyWorkflows && { shouldAbandonLegacyWorkflows: true }),
    database: (stage?: "final") => databases.read(stage),
  };
  try {
    if (input.target === undefined) {
      return await restorePrevious(install, { from: CLI_VERSION, site });
    }
    const replaced = await installRelease(install, { version: input.target, from: CLI_VERSION, site });
    if (!replaced.ok) {
      return replaced;
    }
    return ok({ to: input.target, platform, replaced: replaced.value });
  } finally {
    // A swap cut off part way keeps its folder for the next run, which its journal names; any other is removed.
    if (!(await Bun.file(`${install.folder}/${JOURNAL_FILE}`).exists())) {
      closeStaging(staging.value);
    }
  }
}

/** Under the lock: settle what an earlier run left, or else move the install and report it. */
async function changeLocked(
  command: UpgradeCommand,
  installed: Installed,
  context: UpgradeContext,
): Promise<number> {
  const { mode } = command;
  const { report, rootFlag } = context;
  const { env } = context.environment;
  const { folder } = installed.install;
  const settled = await settleEarlier(installed, { rootFlag, env });
  if (!settled.ok) {
    return reportFailure(report, { failure: settled.error });
  }
  if (settled.value !== undefined) {
    return settledInstead(settled.value, { folder, report, notice: installed.disk?.notice() });
  }
  const target = await targetOf(mode, context);
  if (!target.ok) {
    return reportFailure(report, { failure: target.error });
  }
  const stay = reasonToStay(mode, { target: target.value, move: moveOf(installed) });
  if (stay !== undefined) {
    return reportSuccess(report, {
      wire: { changed: false, current: CLI_VERSION, target: target.value ?? null, reason: stay },
      out: unchangedBlock({ reason: stay, look: report.looks.out }),
      err: [],
    });
  }
  const changed = await replaceBuild({
    installed,
    target: target.value,
    shouldAbandonLegacyWorkflows: command.shouldAbandonLegacyWorkflows === true,
    context,
  });
  if (!changed.ok) {
    return reportFailure(report, { failure: changed.error });
  }
  let kind: "upgraded" | "rolledBack" = "upgraded";
  if (mode.kind === "rollback") {
    kind = "rolledBack";
  }
  const { builtPlatform } = installed;
  using databases = databasesOf(installed, { rootFlag, env });
  return await finishChange(
    {
      kind,
      from: CLI_VERSION,
      to: changed.value.to,
      folder,
      previous: `${folder}/${PREVIOUS_FOLDER}`,
      replaced: changed.value.replaced,
      move: moveOf({ builtPlatform, platform: changed.value.platform ?? builtPlatform }),
      executableName: MULTICALL_NAME,
      notice: installed.disk?.notice(),
    },
    {
      env,
      rootFlag,
      report,
      systemctlFolders: context.host?.systemctlFolders,
      systemdBooted: context.host?.systemdBooted,
      database: async () => (await databases.read()).state,
    },
  );
}

/** Moves the install to the latest release, the one named, or back to its previous build, one run at a time. */
async function changeCommand(command: UpgradeCommand, context: UpgradeContext): Promise<number> {
  const installed = installedOf(context.host ?? {});
  if (!installed.ok) {
    return reportFailure(context.report, { failure: installed.error });
  }
  const lock = lockOf(installed.value.install.folder);
  if (!lock.ok) {
    return reportFailure(context.report, { failure: lock.error });
  }
  try {
    return await changeLocked(command, installed.value, context);
  } finally {
    lock.value.release();
  }
}

/**
 * `upgrade [--check | --to <version> | --rollback] [--abandon-legacy-workflows]`. It exits 0 when it replaced the
 * build and every running daemon unit runs it, or found nothing to do; and 4 when it refused, replacing nothing, or
 * replaced the build but a daemon unit did not restart onto it.
 */
async function upgradeCommand(command: UpgradeCommand, context: UpgradeContext): Promise<number> {
  if (command.mode.kind === "check") {
    return await checkCommand(context);
  }
  return await changeCommand(command, context);
}

export type { UpgradeHost };
export { upgradeCommand };
