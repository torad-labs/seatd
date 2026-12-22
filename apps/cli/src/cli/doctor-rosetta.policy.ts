import type { DoctorCheck } from "./doctor.policy.ts";

/*
 * `seatd doctor`'s line for a Mac with Apple silicon that runs an Intel seatd. Every other check passes there, as
 * Rosetta 2 translates the programs, but each start is slower, and a program in a seat that is built for both runs as
 * Intel too, so an installer run in one picks Intel files. It is said only where it is so, and never fails doctor.
 */

/** What Rosetta 2 translates of seatd here. */
interface Translated {
  /** This seatd, when it is translated: an installed build, or a run from source on an Intel Bun. */
  readonly own: "built" | "source" | undefined;
  /** How many other running seatd programs are: the daemon, the holder, pipes' launchers. */
  readonly running: number;
}

const OWN_STEP = {
  built: "run seatd upgrade, which installs the Apple silicon build",
  source: "run it with the Apple silicon Bun",
} as const;

function programsText(running: number): string {
  if (running === 1) {
    return "1 running seatd program is an Intel one";
  }
  return `${running} running seatd programs are Intel ones`;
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
  if (running > 0) {
    found.push(`${programsText(running)}, and so are the programs in its seats that are built for both`);
    steps.push(
      `restart the daemon, which ends no seat while the holder runs: ${restart}; the holder and each pipe's launcher change at their own next start, and restarting the holder ends every seat it holds`,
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
