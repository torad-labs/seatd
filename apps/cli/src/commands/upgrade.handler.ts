import type { JsonObject } from "@seatd/protocol/json-value.types";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import {
  closeStaging,
  type OwnInstall,
  openStaging,
  ownInstall,
  type Replaced,
} from "../adapters/host-files/install-folder.adapter.ts";
import { restartActiveUnits, type UnitsOutcome } from "../adapters/systemd/user-units.adapter.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import { doctorWire } from "../cli/doctor.policy.ts";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { printOut, type ReportContext, reportFailure, reportSuccess } from "../cli/report.service.ts";
import type { UpgradeCommand, UpgradeMode } from "../cli/upgrade-command.policy.ts";
import { releasePlatform } from "../composition/platform.ts";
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
import { doctorBlock } from "../views/setup-view.policy.ts";
import {
  checkBlock,
  checkWire,
  doneBlock,
  doneWire,
  type UnitResult,
  type UpgradeDone,
  unchangedBlock,
} from "../views/upgrade-view.policy.ts";
import { runChecks } from "./diagnostics-checks.service.ts";

/*
 * `seatd upgrade`: moves the installed seatd to a published release, or back to the build it replaced, while seats
 * keep running (release-install.service.ts), then restarts the daemon's services that are running so they run it,
 * and runs doctor's checks. The holder is never restarted: it holds every seat's terminal, so it keeps the build it
 * started with until its owner chooses to restart it.
 */

/** The units an upgrade restarts when they are running, the daemon first. `seatd-holder.service` is never one. */
const RESTARTED_UNITS: readonly string[] = ["seatd.service", "seatd-agy-mirror.service", "seatd-web.service"];
const PREVIOUS_FOLDER = ".seatd-previous";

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

function unitResultsOf(outcome: UnitsOutcome): readonly UnitResult[] | undefined {
  if (outcome.kind === "noSystemd") {
    return undefined;
  }
  return outcome.units.map((unit): UnitResult => {
    if (unit.outcome === "failed") {
      return { unit: unit.unit, outcome: unit.outcome, reason: unit.reason };
    }
    return { unit: unit.unit, outcome: unit.outcome };
  });
}

/** Restarts the running daemon units, runs doctor's checks and reports; exit 4 when a running unit did not restart. */
async function finish(done: Omit<UpgradeDone, "units">, context: UpgradeContext): Promise<number> {
  const { environment, report } = context;
  const restarted = await restartActiveUnits(RESTARTED_UNITS, {
    env: environment.env,
    systemctlFolders: context.host?.systemctlFolders,
  });
  const result: UpgradeDone = { ...done, units: unitResultsOf(restarted) };
  const checks = await runChecks({ env: environment.env, rootFlag: context.rootFlag });
  const wire: JsonObject = { ...doneWire(result), doctor: doctorWire(checks) };
  const out = [...doneBlock(result, report.looks.out), ...doctorBlock(checks, report.looks.out)];
  const failed = result.units?.filter((unit) => unit.outcome === "failed") ?? [];
  if (failed.length === 0) {
    return reportSuccess(report, { wire, out, err: [] });
  }
  if (!report.isJson) {
    for (const line of out) {
      printOut(report.output, line);
    }
  }
  const failure = upgradeRefusal("RESTART_FAILED", {
    reason: `the build was replaced, but ${failed.map((unit) => unit.unit).join(", ")} did not restart`,
    hint: "systemctl --user status seatd says why; seatd upgrade --rollback puts the replaced build back",
  });
  return reportFailure(report, { failure, result: wire });
}

/** `--check`: the current version, the latest, and whether the latest is newer. Nothing is downloaded but the answer. */
async function checkCommand(context: UpgradeContext): Promise<number> {
  const latest = await latestVersion(context.environment.env);
  if (!latest.ok) {
    return reportFailure(context.report, { failure: latest.error });
  }
  const current = parseReleaseVersion(CLI_VERSION);
  const target = parseReleaseVersion(latest.value);
  const isNewer =
    current !== undefined && target !== undefined && compareReleaseVersions(target, current) > 0;
  const check = { current: CLI_VERSION, latest: latest.value, isNewer };
  return reportSuccess(context.report, {
    wire: checkWire(check),
    out: checkBlock(check, context.report.looks.out),
    err: [],
  });
}

/** The installed build a test names, else the one this process runs from. */
function installOf(host: UpgradeHost): Result<OwnInstall, string> {
  if (host.install !== undefined) {
    return ok(host.install);
  }
  return ownInstall();
}

/** Where the change happens: the installed build and this host's archive platform; or why it cannot happen here. */
function changeTarget(
  host: UpgradeHost,
): Result<{ readonly install: OwnInstall; readonly platform: string }, CliFailure> {
  const install = installOf(host);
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
  return ok({ install: install.value, platform });
}

/** The version a change moves to: the one named, the latest, or undefined for the kept build of a rollback. */
async function targetOf(
  mode: UpgradeMode,
  env: CliEnvironment["env"],
): Promise<Result<string | undefined, CliFailure>> {
  if (mode.kind === "to") {
    return ok(mode.version);
  }
  if (mode.kind === "latest") {
    return await latestVersion(env);
  }
  return ok(undefined);
}

/** Replaces the build in its own private folder, which is removed whatever happens; what was replaced, or why not. */
async function replaceBuild(input: {
  readonly install: OwnInstall;
  readonly target: string | undefined;
  readonly site: Omit<ChangeSite, "staging">;
}): Promise<Result<{ readonly to: string; readonly replaced: readonly Replaced[] }, CliFailure>> {
  const staging = openStaging(input.install.folder);
  if (!staging.ok) {
    return { ok: false, error: fromInstall(staging.error) };
  }
  const site: ChangeSite = { ...input.site, staging: staging.value };
  try {
    if (input.target === undefined) {
      return await restorePrevious(input.install, site);
    }
    const replaced = await installRelease(input.install, { version: input.target, site });
    if (!replaced.ok) {
      return replaced;
    }
    return ok({ to: input.target, replaced: replaced.value });
  } finally {
    closeStaging(staging.value);
  }
}

/** Moves the install to the latest release, the one named, or back to its previous build, and reports it. */
async function changeCommand(mode: UpgradeMode, context: UpgradeContext): Promise<number> {
  const { report, environment } = context;
  const where = changeTarget(context.host ?? {});
  if (!where.ok) {
    return reportFailure(report, { failure: where.error });
  }
  const target = await targetOf(mode, environment.env);
  if (!target.ok) {
    return reportFailure(report, { failure: target.error });
  }
  const stay = reasonToStay(mode, target.value);
  if (stay !== undefined) {
    return reportSuccess(report, {
      wire: { changed: false, current: CLI_VERSION, target: target.value ?? null, reason: stay },
      out: unchangedBlock({ reason: stay, look: report.looks.out }),
      err: [],
    });
  }
  const { install, platform } = where.value;
  const changed = await replaceBuild({
    install,
    target: target.value,
    site: { platform, env: environment.env },
  });
  if (!changed.ok) {
    return reportFailure(report, { failure: changed.error });
  }
  let kind: UpgradeDone["kind"] = "upgraded";
  if (mode.kind === "rollback") {
    kind = "rolledBack";
  }
  const done = {
    kind,
    from: CLI_VERSION,
    to: changed.value.to,
    folder: install.folder,
    previous: `${install.folder}/${PREVIOUS_FOLDER}`,
    replaced: changed.value.replaced,
    executableName: MULTICALL_NAME,
  };
  return await finish(done, context);
}

/**
 * `upgrade [--check | --to <version> | --rollback]`. It exits 0 when it replaced the build or found nothing to do,
 * and 4 when it refused, replacing nothing, or when the build was replaced but a running daemon unit did not restart.
 */
async function upgradeCommand(command: UpgradeCommand, context: UpgradeContext): Promise<number> {
  if (command.mode.kind === "check") {
    return await checkCommand(context);
  }
  return await changeCommand(command.mode, context);
}

export type { UpgradeHost };
export { upgradeCommand };
