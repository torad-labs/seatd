import type { DoctorCheck } from "./doctor.policy.ts";

/*
 * `seatd doctor`'s line for a Mac with Apple silicon that runs an Intel seatd. Every other check passes there, as
 * Rosetta 2 translates the programs, but each start is slower, and a program in a seat that is built for both runs as
 * Intel too, so an installer run in one picks Intel files. It is said only where it is so, and never fails doctor.
 */

/** What Rosetta 2 translates of seatd here. */
interface Translated {
  /**
   * This seatd, when it is translated, by what changes its build: `seatd upgrade`, the program that manages its folder,
   * nothing of seatd's own for a copy outside an installed release, or the Bun that runs it from source.
   */
  readonly own: "installed" | "managed" | "loose" | "source" | undefined;
  /** The other running seatd programs that are, by pid: a daemon, a holder, pipes' launchers. */
  readonly running: readonly number[];
}

const OWN_STEP = {
  installed:
    "run seatd upgrade, which installs the Apple silicon build of the latest release unless this one is newer",
  managed: "have the program that installed this seatd install its Apple silicon build",
  loose: "install the Apple silicon release in its place",
  source: "run it with the Apple silicon Bun",
} as const;

function programsText(running: readonly number[]): string {
  if (running.length === 1) {
    return `1 running seatd program is an Intel one (pid ${running.join()})`;
  }
  return `${running.length} running seatd programs are Intel ones (pids ${running.join(", ")})`;
}

/** The line, or undefined where nothing of seatd is translated. `restart` is the command that restarts the daemon. */
export function rosettaCheck(translated: Translated, restart: string): DoctorCheck | undefined {
  const { own, running } = translated;
  const found: string[] = [];
  const steps: string[] = [];
  if (own !== undefined) {
    found.push("this seatd is an Intel build");
    steps.push(OWN_STEP[own]);
  }
  if (running.length > 0) {
    found.push(
      `${programsText(running)}, and a program in a seat of theirs that is built for both runs as Intel too`,
    );
    steps.push(
      `restart the daemon, which ends no seat while the holder runs: ${restart}; terminal seats, new ones included, still run as Intel until the holder restarts too, which ends every seat it holds, and a pipe seat until it is started again; a program of another root or install is restarted there`,
    );
  }
  if (found.length === 0) {
    return undefined;
  }
  return {
    name: "rosetta",
    status: "warn",
    detail: `on this Mac's Apple silicon, Rosetta 2 translates seatd: ${found.join("; ")}`,
    remediation: steps.join("; then "),
  };
}

export type { Translated };
