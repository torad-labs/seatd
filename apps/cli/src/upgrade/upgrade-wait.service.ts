import { ok, type Result } from "@seatd/protocol/protocol-result";
import { buildFacts } from "../adapters/host-files/build-version.adapter.ts";
import type { CliEnvironment } from "../cli/cli-environment.types.ts";
import { CLI_VERSION } from "../cli/cli-version.ts";
import type { CliFailure } from "../cli/exit-codes.policy.ts";
import { type ReportContext, reportFailure, reportSuccess } from "../cli/report.service.ts";
import type { UpgradeCommand, UpgradeMode } from "../cli/upgrade-command.policy.ts";
import { unchangedBlock } from "../views/upgrade-view.policy.ts";
import type { Installed, InstallHost } from "./installed-folder.service.ts";
import { latestVersion, upgradeRefusal } from "./release-install.service.ts";

type UpgradeHost = InstallHost;
interface UpgradeContext {
  readonly environment: CliEnvironment;
  readonly rootFlag: string | undefined;
  readonly report: ReportContext;
  readonly host?: UpgradeHost | undefined;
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

type WriterResult = { kind: "finished"; exit: number } | { kind: "ready" };

/** The executable answering this command can now be the old build. Never invert a completed rollback. */
async function afterWriter(
  command: UpgradeCommand,
  installed: Installed,
  context: UpgradeContext & { readonly hasWaited: boolean },
): Promise<WriterResult> {
  if (!context.hasWaited) {
    return { kind: "ready" };
  }
  const { folder, executable } = installed.install;
  const actual = await buildFacts(executable, { root: folder, env: context.environment.env });
  if (!actual.ok) {
    return {
      kind: "finished",
      exit: reportFailure(context.report, {
        failure: upgradeRefusal("INSTALL_FAILED", { reason: actual.error }),
      }),
    };
  }
  if (
    actual.value.version === CLI_VERSION &&
    (actual.value.platform ?? installed.builtPlatform) === installed.builtPlatform
  ) {
    return { kind: "ready" };
  }
  const target = await targetOf(command.mode, context);
  if (!target.ok) {
    return { kind: "finished", exit: reportFailure(context.report, { failure: target.error }) };
  }
  const current = actual.value.version;
  if (target.value === current && (actual.value.platform ?? installed.platform) === installed.platform) {
    const reason = `seatd ${current} was installed by the active upgrade`;
    return {
      kind: "finished",
      exit: reportSuccess(context.report, {
        wire: { changed: false, current, target: current, reason },
        out: unchangedBlock({ reason, look: context.report.looks.out }),
        err: [],
      }),
    };
  }
  return {
    kind: "finished",
    exit: reportFailure(context.report, {
      failure: upgradeRefusal("INSTALL_FAILED", {
        reason: `The installed build changed to ${current} during the wait. The previous rollback target may have changed too.`,
        hint: "Use seatd upgrade --check to inspect this build or --to <version> for a specific release.",
      }),
    }),
  };
}

export type { UpgradeContext, UpgradeHost };
export { afterWriter, targetOf };
