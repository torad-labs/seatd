import { fileErrorCause, isMissingFile } from "@seatd/client/root-finder";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import {
  type HarnessProfilesCheckResult,
  readHarnessProfilesCheckResult,
} from "@seatd/protocol/verb-harness-profiles-check";
import { verbSpecOf } from "@seatd/protocol/verbs";
import type { Environment } from "../cli/cli-environment.types.ts";
import type { DoctorCheck } from "../cli/doctor.policy.ts";
import { judgeProfiles, profilesFilePathIn } from "../cli/doctor-profiles.policy.ts";
import { failureOf } from "../cli/exit-codes.policy.ts";

/*
 * `seatd doctor`'s profiles line. A daemon that answers judges its profiles file itself, as its reload would and
 * with its own environment (`harnessProfilesCheck`); with none to ask, the file is read here
 * (`doctor-profiles.policy.ts`), and the line says so.
 */

const PROFILES_CHECK_CAPABILITY: string | undefined = verbSpecOf("harnessProfilesCheck").capability;

function profilesLine(status: DoctorCheck["status"], detail: string): DoctorCheck {
  return { name: "profiles", status, detail };
}

function withWarnings(detail: string, warnings: readonly string[]): string {
  if (warnings.length === 0) {
    return detail;
  }
  return `${detail}; ${warnings.length} warning(s), which the daemon ignores: ${warnings.join("; ")}`;
}

/** The model switches in force, each naming where it came from, as the daemon says them. */
function withSwitches(detail: string, switches: readonly string[]): string {
  if (switches.length === 0) {
    return detail;
  }
  return `${detail}; model switches: ${switches.join("; ")}`;
}

function lineOfVerdict(verdict: HarnessProfilesCheckResult): DoctorCheck {
  if (!verdict.isUsable) {
    return profilesLine(
      "fail",
      `the daemon would keep the profiles it has: ${verdict.reason ?? "no reason given"}`,
    );
  }
  const detail = `the daemon would load ${verdict.providers.length} configured profile(s) from ${verdict.file}`;
  return profilesLine("ok", withSwitches(withWarnings(detail, verdict.warnings), verdict.switches));
}

/** The daemon's own verdict on its profiles file, or undefined when this daemon cannot give one. */
async function daemonProfilesCheck(client: SeatdClient): Promise<DoctorCheck | undefined> {
  if (
    PROFILES_CHECK_CAPABILITY === undefined ||
    !client.hello.capabilities.includes(PROFILES_CHECK_CAPABILITY)
  ) {
    return undefined;
  }
  const answered = await client.call("harnessProfilesCheck", { read: readHarnessProfilesCheckResult });
  if (!answered.ok) {
    const failure = failureOf(answered.error);
    return profilesLine("fail", `the daemon did not judge its profiles: ${failure.error}: ${failure.reason}`);
  }
  return lineOfVerdict(answered.value);
}

/** The file's text, undefined when there is none, or why it cannot be read. */
async function profilesFileText(path: string): Promise<Result<string | undefined, string>> {
  try {
    return ok(await Bun.file(path).text());
  } catch (error) {
    if (isMissingFile(error)) {
      return ok(undefined);
    }
    return err(`${path} cannot be read: ${fileErrorCause(error)}`);
  }
}

/** The profiles read here, from this command's environment and the root's file, for when no daemon answers. */
async function offlineProfilesCheck(root: Result<string, string>, env: Environment): Promise<DoctorCheck> {
  if (!root.ok) {
    return profilesLine("skipped", "needs the root");
  }
  const path = profilesFilePathIn(root.value);
  const text = await profilesFileText(path);
  if (!text.ok) {
    return profilesLine("fail", text.error);
  }
  const judged = judgeProfiles({ env, file: { path, text: text.value } });
  if (!judged.ok) {
    return profilesLine("fail", judged.error);
  }
  return profilesLine("ok", `${judged.value} (read here: no daemon answered to judge them)`);
}

export { daemonProfilesCheck, offlineProfilesCheck };
