import {
  type BuildIdentity,
  compareBuilds,
  describeBuild,
  describePeerBuild,
} from "@seatd/protocol/build-identity";
import type { DoctorCheck } from "./doctor.policy.ts";

/*
 * `seatd doctor`'s build check: whether the daemon is the build of this seatd, and its holder the build of the daemon.
 * An install replaces files, not running programs, so a daemon a restart missed keeps running the old build and a fix
 * seems not to have landed. The holder keeps its build across daemon upgrades on purpose, since restarting it ends
 * every terminal seat it holds; that is shown, never refused. Either mismatch warns and never fails doctor.
 */

/** The builds a daemon's hello named: none from a daemon older than build identities, and its holder's (HelloMessage). */
interface HeardBuilds {
  readonly daemon: BuildIdentity | undefined;
  /** Null when the holder names no build, undefined when the daemon has no holder or names none. */
  readonly holder: BuildIdentity | null | undefined;
}

/** What this part of the check found: its words, and its next step when the two builds differ. */
interface Finding {
  readonly detail: string;
  readonly step: string | undefined;
}

/** Said when the holder is another build than the daemon. */
const HOLDER_STEP =
  "the holder keeps its build until it restarts, on purpose: restarting it ends every terminal seat it holds, so " +
  "restart it only for a fix the holder needs (docs/deployment.md)";

/** The daemon against this seatd. */
function daemonFinding(own: BuildIdentity, daemon: BuildIdentity | undefined, restart: string): Finding {
  const step =
    "restart the daemon so it runs the installed build, which ends no seat while the holder runs: " +
    `${restart}; if the daemon is the build you meant, the seatd on PATH is the stale one`;
  if (daemon === undefined) {
    return {
      detail: `the daemon is ${describePeerBuild(daemon)}, and this seatd is ${describeBuild(own)}`,
      step,
    };
  }
  const compared = compareBuilds(own, daemon);
  if (compared.kind === "different") {
    const detail = `the daemon is ${describeBuild(daemon)}, and this seatd is ${describeBuild(own)}`;
    return { detail: `${detail} (they differ in ${compared.differences.join(", ")})`, step };
  }
  if (compared.kind === "source") {
    return {
      detail: `nothing to compare, as one runs from source: the daemon is ${describeBuild(daemon)}, this seatd ${describeBuild(own)}`,
      step: undefined,
    };
  }
  return { detail: `the daemon and this seatd are one build, ${describeBuild(own)}`, step: undefined };
}

/** The holder against the daemon, or nothing where the daemon names no holder. */
function holderFinding(
  daemon: BuildIdentity | undefined,
  holder: BuildIdentity | null | undefined,
): Finding[] {
  if (holder === undefined) {
    return [];
  }
  if (holder === null || daemon === undefined || compareBuilds(daemon, holder).kind === "different") {
    return [{ detail: `its holder is ${describePeerBuild(holder)}`, step: HOLDER_STEP }];
  }
  return [];
}

/**
 * The build check, given this seatd's build and the builds the daemon's hello named, or undefined where no hello was
 * had. `restart` is the command that restarts the daemon on this host.
 */
export function buildCheck(input: {
  readonly own: BuildIdentity;
  readonly builds: HeardBuilds | undefined;
  readonly restart: string;
}): DoctorCheck {
  if (input.builds === undefined) {
    return { name: "build", status: "skipped", detail: "needs the hello" };
  }
  const { daemon, holder } = input.builds;
  const findings = [daemonFinding(input.own, daemon, input.restart), ...holderFinding(daemon, holder)];
  const steps = findings.flatMap((finding) => finding.step ?? []);
  const detail = findings.map((finding) => finding.detail).join("; ");
  if (steps.length === 0) {
    return { name: "build", status: "ok", detail };
  }
  return { name: "build", status: "warn", detail, remediation: steps.join("; ") };
}

export type { HeardBuilds };
