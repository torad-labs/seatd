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
 * seems not to have landed: that warns, since restarting the daemon ends no seat. The holder keeps its build across
 * daemon upgrades by design, since restarting it ends every terminal seat it holds, so its build is shown and is no
 * fault. A holder whose build could not serve this daemon is one of another holder protocol, and the daemon refuses
 * that one at its welcome (holder-session.ts), so the holder a daemon names always serves it. Nothing here fails doctor.
 */

/**
 * What a daemon said of its builds: those its `builds` reply named, none from a daemon whose hello does not list
 * `builds` (older than build identities), or nothing known when it lists `builds` and the answer did not come.
 */
type HeardBuilds =
  | {
      readonly kind: "named";
      readonly daemon: BuildIdentity;
      /** Null when the holder names no build, undefined when the daemon has no holder. */
      readonly holder: BuildIdentity | null | undefined;
    }
  | { readonly kind: "older" }
  | { readonly kind: "unasked"; readonly reason: string };

/** What this part of the check found: its words, and its next step when the two builds differ. */
interface Finding {
  readonly detail: string;
  readonly step: string | undefined;
}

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

/**
 * The holder against the daemon, said and never warned of: a holder of another build is one an upgrade left running,
 * by design. Nothing where the daemon names no holder or the two are one build.
 */
function holderFinding(daemon: BuildIdentity, holder: BuildIdentity | null | undefined): Finding[] {
  if (holder === undefined) {
    return [];
  }
  if (holder === null || compareBuilds(daemon, holder).kind === "different") {
    return [
      {
        detail: `its holder is ${describePeerBuild(holder)}, kept across daemon upgrades by design, which is no fault`,
        step: undefined,
      },
    ];
  }
  return [];
}

/**
 * The build check, given this seatd's build and what the daemon said of its builds, or undefined where no hello was
 * had. A daemon that could not be asked is skipped, never taken for an older one.
 * `restart` is the command that restarts the daemon on this host.
 */
export function buildCheck(input: {
  readonly own: BuildIdentity;
  readonly builds: HeardBuilds | undefined;
  readonly restart: string;
}): DoctorCheck {
  const { builds } = input;
  if (builds === undefined) {
    return { name: "build", status: "skipped", detail: "needs the hello" };
  }
  if (builds.kind === "unasked") {
    return {
      name: "build",
      status: "skipped",
      detail: `could not ask the daemon its build: ${builds.reason}`,
    };
  }
  let findings = [daemonFinding(input.own, undefined, input.restart)];
  if (builds.kind === "named") {
    findings = [
      daemonFinding(input.own, builds.daemon, input.restart),
      ...holderFinding(builds.daemon, builds.holder),
    ];
  }
  const steps = findings.flatMap((finding) => finding.step ?? []);
  const detail = findings.map((finding) => finding.detail).join("; ");
  if (steps.length === 0) {
    return { name: "build", status: "ok", detail };
  }
  return { name: "build", status: "warn", detail, remediation: steps.join("; ") };
}

export type { HeardBuilds };
