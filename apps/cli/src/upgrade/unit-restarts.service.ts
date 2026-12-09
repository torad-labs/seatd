import { folderOfProgram } from "../adapters/host-files/install-folder.adapter.ts";
import { restartUnit, systemctlIn, unitProgram, unitState } from "../adapters/systemd/user-units.adapter.ts";

/*
 * After a build is replaced, the daemon's units that run it are restarted so they run the new one, the daemon first,
 * then the programs that talk to it. A unit is restarted only when it is running and runs a program from the folder
 * that was changed: one that runs another install is named, not restarted as if it had been upgraded. Once a unit's
 * restart fails, or the manager cannot be asked, the units after it are not asked: they would start against a daemon
 * that did not. The holder's unit is never among them; it holds every seat's terminal.
 */

/** The units an upgrade restarts when they run this folder's build, the daemon first. `seatd-holder.service` is never one. */
const RESTARTED_UNITS: readonly string[] = ["seatd.service", "seatd-agy-mirror.service", "seatd-web.service"];

/** What became of one unit. */
type UnitResult =
  | { readonly unit: string; readonly outcome: "restarted" }
  | { readonly unit: string; readonly outcome: "notActive" }
  | { readonly unit: string; readonly outcome: "failed"; readonly reason: string }
  | { readonly unit: string; readonly outcome: "unreachable"; readonly reason: string }
  | { readonly unit: string; readonly outcome: "elsewhere"; readonly program: string }
  | { readonly unit: string; readonly outcome: "notAsked"; readonly reason: string };

type Env = Readonly<Record<string, string | undefined>>;

/** Whether the units after this one are still asked: not after a failed restart or a manager that did not answer. */
function stopsTheRest(result: UnitResult): boolean {
  return result.outcome === "failed" || result.outcome === "unreachable";
}

async function settleUnit(
  unit: string,
  input: { readonly program: string; readonly folder: string; readonly env: Env },
): Promise<UnitResult> {
  const { program, env } = input;
  const state = await unitState(program, { unit, env });
  if (state.kind === "unreachable") {
    return { unit, outcome: "unreachable", reason: state.reason };
  }
  if (state.kind === "inactive") {
    return { unit, outcome: "notActive" };
  }
  const started = (await unitProgram(program, { unit, env })) ?? "a program systemctl did not name";
  // Both sides with every link followed, so a folder reached through a link (macOS's /tmp) is still itself.
  if (folderOfProgram(started) !== folderOfProgram(`${input.folder}/seatd`)) {
    return { unit, outcome: "elsewhere", program: started };
  }
  const failed = await restartUnit(program, { unit, env });
  if (failed !== undefined) {
    return { unit, outcome: "failed", reason: failed };
  }
  return { unit, outcome: "restarted" };
}

/** Each daemon unit's outcome, in order; or undefined where there is no systemctl, as on macOS. */
async function restartDaemonUnits(input: {
  readonly folder: string;
  readonly env: Env;
  readonly systemctlFolders?: readonly string[] | undefined;
}): Promise<readonly UnitResult[] | undefined> {
  const program = systemctlIn(input.systemctlFolders);
  if (program === undefined) {
    return undefined;
  }
  // One at a time, in order: the daemon restarts before the programs that talk to it.
  return await RESTARTED_UNITS.reduce<Promise<readonly UnitResult[]>>(async (before, unit) => {
    const done = await before;
    const stopper = done.find(stopsTheRest);
    if (stopper !== undefined) {
      return [...done, { unit, outcome: "notAsked", reason: `${stopper.unit} did not restart` }];
    }
    return [...done, await settleUnit(unit, { program, folder: input.folder, env: input.env })];
  }, Promise.resolve([]));
}

export type { UnitResult };
export { restartDaemonUnits };
