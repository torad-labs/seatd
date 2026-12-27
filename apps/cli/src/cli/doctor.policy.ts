import { CAPABILITY, type Capability, isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";

/** The order the two programs start in: the daemon waits only 10 s for its holder's socket. */
const START_ORDER: readonly string[] = ["seatd-holder", "seatd-daemon"];

/**
 * What `seatd doctor` checks, in order (docs/cli-reference.md §7). A check that needs an earlier one is
 * skipped when that one failed, so one missing socket is one failing line and not four. `holder` is the
 * terminal holder's socket, which must be up before the daemon starts, and `systemd` is the user manager
 * a Linux seat's scope is started through. `build` is whether the daemon runs this seatd's build, with its holder's
 * said beside it (doctor-build.policy.ts). For an installed seatd with `seatd-pipe` beside it, `agent-check` says,
 * for each agent a Desktop session can run on, whether it passed on the installed build, and `pipe-builds` whether
 * running sessions run that build, `workflow-sessions` that it is too old to run a workflow's, when it is, and
 * `check-data` what is wrong with the agent check data, when anything is (doctor-agents.policy.ts); none ever fails
 * doctor. `rosetta` is there only on a Mac with Apple silicon that runs an Intel seatd (doctor-rosetta.policy.ts).
 */
export type DoctorCheckName =
  | "socket"
  | "token"
  | "hello"
  | "capabilities"
  | "profiles"
  | "holder"
  | "systemd"
  | "build"
  | "rosetta"
  | "agent-check"
  | "pipe-builds"
  | "workflow-sessions"
  | "check-data";

/** A check passed (`ok`, the wire value scripts already read), failed, passed with a warning, or could not run. */
export type DoctorStatus = "ok" | "fail" | "warn" | "skipped";

export interface DoctorCheck {
  readonly name: DoctorCheckName;
  readonly status: DoctorStatus;
  readonly detail: string;
  /** What to do about a check that failed or warned, as a command a new user can run. */
  readonly remediation?: string | undefined;
}

/**
 * The capabilities the CLI needs of a daemon: attach in both modes, `write` encodings, and the three
 * fleet groups under their seatd names, which a daemon from before 10e answers under its `fleet-*` ones
 * (docs/cli-reference.md section 5). An extension's capability is never one: a daemon that runs no extension is
 * fully usable (docs/architecture.md section 6).
 */
export const REQUIRED_CAPABILITIES: readonly Capability[] = [
  CAPABILITY.attachEventDiverged,
  CAPABILITY.attachStream,
  CAPABILITY.viewportAttach,
  CAPABILITY.writeEnc,
  CAPABILITY.seatLifecycle,
  CAPABILITY.seatMessaging,
  CAPABILITY.seatStatus,
];

/** The required capabilities a daemon did not advertise under either name, each by its seatd name. */
export function missingCapabilities(advertised: readonly string[]): readonly Capability[] {
  return REQUIRED_CAPABILITIES.filter((capability) => !isCapabilityAdvertised(advertised, capability));
}

export function failedChecks(checks: readonly DoctorCheck[]): readonly DoctorCheck[] {
  return checks.filter((check) => check.status === "fail");
}

/** Every check as it ran, with its remediation or null, and the order the programs start in. */
export function doctorWire(checks: readonly DoctorCheck[]): JsonObject {
  return {
    checks: checks.map((check) => ({
      name: check.name,
      status: check.status,
      detail: check.detail,
      remediation: check.remediation ?? null,
    })),
    startOrder: [...START_ORDER],
  };
}
