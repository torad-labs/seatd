import { BUILD_HELLO_CAPABILITIES } from "@seatd/protocol/build-capabilities";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { PROTOCOL_VERSION_1 } from "@seatd/protocol/protocol-version";
import { screenLibraryState } from "../adapters/screen-library/screen-library.adapter.ts";
import type { CliEnvironment, Environment } from "../cli/cli-environment.types.ts";
import { buildCommit, CLI_VERSION } from "../cli/cli-version.ts";
import { type DoctorCheck, doctorWire, failedChecks } from "../cli/doctor.policy.ts";
import { type CliFailure, EXIT_CODE } from "../cli/exit-codes.policy.ts";
import { connectToDaemon } from "../cli/fleet-connection.adapter.ts";
import { printOut, type ReportContext, reportFailure, reportSuccess } from "../cli/report.service.ts";
import { doctorBlock, versionBlock } from "../views/setup-view.policy.ts";
import { runChecks } from "./diagnostics-checks.service.ts";
import { hostFacts, sourceCommit } from "./diagnostics-host.adapter.ts";

/** Prints the checks and returns the exit code: 0 when no check failed, 4 otherwise. */
function reportChecks(report: ReportContext, checks: readonly DoctorCheck[]): number {
  const failed = failedChecks(checks);
  if (failed.length === 0) {
    return reportSuccess(report, {
      wire: doctorWire(checks),
      out: doctorBlock(checks, report.looks.out),
      err: [],
    });
  }
  if (!report.isJson) {
    for (const line of doctorBlock(checks, report.looks.out)) {
      printOut(report.output, line);
    }
  }
  const failure: CliFailure = {
    exitCode: EXIT_CODE.refused,
    error: "DOCTOR_FAILED",
    reason: `${failed.length} of ${checks.length} checks failed: ${failed.map((entry) => entry.name).join(", ")}`,
  };
  if (report.isJson) {
    return reportFailure(report, { failure, result: doctorWire(checks) });
  }
  return failure.exitCode;
}

/** The daemon half of `version`: its protocol and capabilities, or why they are not known. */
type DaemonSection =
  | { readonly reachable: false; readonly reason: string; readonly hint?: string | undefined }
  | {
      readonly reachable: true;
      readonly protocolVersion: number;
      readonly capabilities: readonly string[];
    };

async function daemonSection(input: {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
}): Promise<DaemonSection> {
  const connected = await connectToDaemon(input);
  if (!connected.ok) {
    return { reachable: false, reason: connected.error.reason, hint: connected.error.hint };
  }
  const client = connected.value;
  client.close();
  return {
    reachable: true,
    protocolVersion: client.hello.protocolVersion,
    capabilities: [...client.hello.capabilities],
  };
}

/** `version --json`'s daemon object: the human view's fields, with `protocol` and `version` beside them. */
function daemonWire(daemon: DaemonSection): JsonObject {
  if (!daemon.reachable) {
    return {
      reachable: false,
      reason: daemon.reason,
      hint: daemon.hint ?? null,
      version: null,
      protocol: null,
    };
  }
  // The hello names no daemon version, so none is known here.
  return {
    reachable: true,
    protocolVersion: daemon.protocolVersion,
    capabilities: [...daemon.capabilities],
    version: null,
    protocol: daemon.protocolVersion,
  };
}

/**
 * `doctor`: socket, token, handshake, capabilities, profiles, the terminal holder and the user's systemd, one line
 * each with what to do about any that failed, and an overall line last. It exits 0 only when no check failed, and 4
 * otherwise; a daemon that is down is a failing check, never an exception.
 */
export async function doctorCommand(input: {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
  readonly report: ReportContext;
}): Promise<number> {
  const checks = await runChecks({ env: input.env, rootFlag: input.rootFlag });
  return reportChecks(input.report, checks);
}

/**
 * `version`: this build's version, always, and the daemon's protocol and capabilities when it answers. `--json` adds
 * the commit, the platform, Bun's version, the protocol this CLI speaks and the capabilities this build's daemon
 * advertises, which a dependent reads to judge the build without starting a daemon, the database schema it opens, and
 * whether its screen library loads here. A daemon that does not answer is reported as unreachable with the reason; the
 * exit is 0 either way.
 */
export async function versionCommand(input: {
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  readonly report: ReportContext;
}): Promise<typeof EXIT_CODE.ok> {
  const daemon = await daemonSection({ env: input.environment.env, rootFlag: input.rootFlag });
  const out = versionBlock({ version: CLI_VERSION, daemon, look: input.report.looks.out });
  if (!input.report.isJson) {
    return reportSuccess(input.report, { wire: null, out, err: [] });
  }
  const wire: JsonObject = {
    version: CLI_VERSION,
    commit: buildCommit() ?? sourceCommit() ?? null,
    ...hostFacts(),
    protocol: PROTOCOL_VERSION_1,
    capabilities: [...BUILD_HELLO_CAPABILITIES],
    schema: DATABASE_SCHEMA,
    screenLibrary: screenLibraryState(),
    daemon: daemonWire(daemon),
  };
  return reportSuccess(input.report, { wire, out, err: [] });
}
