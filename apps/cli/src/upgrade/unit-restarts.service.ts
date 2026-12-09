import { chooseNamedRoot } from "@seatd/protocol/root-folder";
import { entryAt } from "../adapters/host-files/folder-entry.adapter.ts";
import { folderOfProgram } from "../adapters/host-files/install-folder.adapter.ts";
import {
  restartUnit,
  SYSTEMD_BOOTED,
  systemctlFolders,
  systemctlIn,
  unitEnvironment,
  unitProgram,
  unitState,
} from "../adapters/systemd/user-units.adapter.ts";

/*
 * After a build is replaced, the daemon's units that run it are restarted so they run the new one, the daemon first,
 * then the programs that talk to it. A unit is restarted only when it is running and runs a program from the folder
 * that was changed: one that runs another install is named, not restarted as if it had been upgraded. Once a unit's
 * restart fails, or the manager cannot be asked, the units after it are not asked: they would start against a daemon
 * that did not. The holder's unit is never among them; it holds every seat's terminal. A host systemd booted whose
 * systemctl cannot be found is said as a manager that could not be asked, never as a host with no systemd.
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

/** Each daemon unit's outcome, in order; or undefined where there is no systemd, as on macOS. */
async function restartDaemonUnits(input: {
  readonly folder: string;
  readonly env: Env;
  readonly systemctlFolders?: readonly string[] | undefined;
  /** What exists only where systemd booted; a test names one of its own. */
  readonly systemdBooted?: string | undefined;
}): Promise<readonly UnitResult[] | undefined> {
  const folders = systemctlFolders({ named: input.systemctlFolders, env: input.env });
  const program = systemctlIn(folders);
  if (program === undefined) {
    if (entryAt(input.systemdBooted ?? SYSTEMD_BOOTED).kind === "absent") {
      return undefined;
    }
    const reason = `systemd runs here, but no systemctl was found in ${folders.join(", ")}`;
    const [daemon = "seatd.service", ...rest] = RESTARTED_UNITS;
    return [
      { unit: daemon, outcome: "unreachable", reason },
      ...rest.map(
        (unit): UnitResult => ({ unit, outcome: "notAsked", reason: `${daemon} could not be asked about` }),
      ),
    ];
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

/**
 * The root the daemon's unit names in its environment (SEATD_ROOT, or the name it had before), for a daemon that is not
 * running now; undefined where there is no systemctl, the unit cannot be read, or it names none.
 */
async function daemonUnitRoot(input: {
  readonly env: Env;
  readonly systemctlFolders?: readonly string[] | undefined;
}): Promise<string | undefined> {
  const program = systemctlIn(systemctlFolders({ named: input.systemctlFolders, env: input.env }));
  if (program === undefined) {
    return undefined;
  }
  const [daemon = "seatd.service"] = RESTARTED_UNITS;
  const variables = await unitEnvironment(program, { unit: daemon, env: input.env });
  if (variables === undefined) {
    return undefined;
  }
  const root = chooseNamedRoot(variables);
  if (!root.ok) {
    return undefined;
  }
  return root.value;
}

export type { UnitResult };
export { daemonUnitRoot, restartDaemonUnits };
