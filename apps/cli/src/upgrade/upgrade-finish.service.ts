import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { Environment } from "../cli/cli-environment.types.ts";
import { doctorWire } from "../cli/doctor.policy.ts";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { printOut, type ReportContext, reportFailure, reportSuccess } from "../cli/report.service.ts";
import { runChecks } from "../commands/diagnostics-checks.service.ts";
import { doctorBlock } from "../views/setup-view.policy.ts";
import { doneBlock, doneWire, type UnitResult, type UpgradeDone } from "../views/upgrade-view.policy.ts";
import type { DatabaseNow } from "./database-guard.policy.ts";
import { rollbackAdvice } from "./database-refusal.service.ts";
import { upgradeRefusal } from "./release-install.service.ts";
import { restartDaemonUnits, type UnitResult as UnitOutcome } from "./unit-restarts.service.ts";

/*
 * What follows a replaced build: the daemon's units that run it are restarted (unit-restarts.service.ts), doctor's
 * checks run, and the person reads both. The exit is 0 only when every running daemon unit now runs the new build or
 * there is no systemd to ask; a unit whose restart failed, a manager that could not be asked, and a unit that runs
 * another install are each exit 4, with the build already replaced and saying so.
 */

interface FinishContext {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
  readonly report: ReportContext;
  readonly systemctlFolders?: readonly string[] | undefined;
  readonly systemdBooted?: string | undefined;
  /** The schema the build now in place opens. */
  readonly opens: number | undefined;
  /** The database as it is read now, after the restarts, to say whether a rollback would be let through. */
  database(): Promise<DatabaseNow>;
}

function resultOf(outcome: UnitOutcome): UnitResult {
  switch (outcome.outcome) {
    case "failed":
    case "unreachable":
    case "notAsked":
      return { unit: outcome.unit, outcome: outcome.outcome, reason: outcome.reason };
    case "elsewhere":
      return { unit: outcome.unit, outcome: outcome.outcome, program: outcome.program };
    default:
      return { unit: outcome.unit, outcome: outcome.outcome };
  }
}

/** The refusal a finished change ends with, or undefined when every running daemon unit runs the new build. */
async function unitsFailure(done: UpgradeDone, context: FinishContext): Promise<CliFailure | undefined> {
  const units = done.units ?? [];
  const failed = units.filter((unit) => unit.outcome === "failed").map((unit) => unit.unit);
  if (failed.length > 0) {
    const replaced = { version: done.from, folder: done.previous, inPlace: context.opens };
    const back = await rollbackAdvice(replaced, await context.database());
    return upgradeRefusal("RESTART_FAILED", {
      reason: `the build was replaced, but ${failed.join(", ")} did not restart`,
      hint: `journalctl --user -u ${failed[0]} says why; ${back}`,
    });
  }
  const unreachable = units.find((unit) => unit.outcome === "unreachable");
  if (unreachable !== undefined) {
    return upgradeRefusal("DAEMON_NOT_RESTARTED", {
      reason: `the build was replaced, but the user's systemd could not be asked (${unreachable.reason ?? ""}), so the daemon was not restarted and still runs the old build`,
      hint: "from a shell that reaches the user's systemd: systemctl --user restart seatd",
    });
  }
  const elsewhere = units.filter((unit) => unit.outcome === "elsewhere");
  if (elsewhere.length > 0) {
    const runs = elsewhere.map((unit) => `${unit.unit} runs ${unit.program ?? "another program"}`).join("; ");
    return upgradeRefusal("DAEMON_NOT_RESTARTED", {
      reason: `the build in ${done.folder} was replaced, but ${runs}, so it was not restarted and does not run this build`,
      hint: "run seatd upgrade with the seatd of the install the service runs",
    });
  }
  return undefined;
}

/** Restarts the running daemon units, runs doctor's checks and reports the change; the exit code. */
async function finishChange(done: Omit<UpgradeDone, "units">, context: FinishContext): Promise<number> {
  const { report } = context;
  const units = await restartDaemonUnits({
    folder: done.folder,
    env: context.env,
    systemctlFolders: context.systemctlFolders,
    systemdBooted: context.systemdBooted,
  });
  const result: UpgradeDone = { ...done, units: units?.map(resultOf) };
  const checks = await runChecks({ env: context.env, rootFlag: context.rootFlag, isReplaced: true });
  const wire: JsonObject = { ...doneWire(result), doctor: doctorWire(checks) };
  const out = [...doneBlock(result, report.looks.out), ...doctorBlock(checks, report.looks.out)];
  const failure = await unitsFailure(result, context);
  if (failure === undefined) {
    return reportSuccess(report, { wire, out, err: [] });
  }
  if (!report.isJson) {
    for (const line of out) {
      printOut(report.output, line);
    }
  }
  return reportFailure(report, { failure, result: wire });
}

export { finishChange };
