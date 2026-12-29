import { findRoot } from "@seatd/client/root-finder";
import { err, ok, type Result } from "@seatd/protocol/protocol-result";
import { chooseNamedRoot } from "@seatd/protocol/root-folder";
import { entryAt } from "../adapters/host-files/folder-entry.adapter.ts";
import { folderOfProgram } from "../adapters/host-files/install-folder.adapter.ts";
import {
  restartUnit,
  SYSTEMD_BOOTED,
  systemctlFolders,
  systemctlIn,
  unitEnvironments,
  unitProgram,
  unitState,
} from "../adapters/systemd/user-units.adapter.ts";
import type { Environment } from "../cli/cli-environment.types.ts";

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

/** Whether the units after this one are still asked: not after a failed restart or a manager that did not answer. */
function stopsTheRest(result: UnitResult): boolean {
  return result.outcome === "failed" || result.outcome === "unreachable";
}

async function settleUnit(
  unit: string,
  input: { readonly program: string; readonly folder: string; readonly env: Environment },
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
  readonly env: Environment;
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

/** All the daemon roots named by the user manager, the service and its environment files. */
async function environmentRoots(
  sources: readonly Result<Environment, string>[],
  home: string | undefined,
): Promise<Result<string, string>[]> {
  const roots: Result<string, string>[] = [];
  const effective = Object.fromEntries([["HOME", home]]);
  for (const source of sources) {
    if (source.ok) {
      Object.assign(effective, source.value);
      const root = chooseNamedRoot(source.value);
      if (!root.ok) {
        roots.push(err("the daemon environment does not name an unambiguous absolute root"));
      } else if (root.value !== undefined) {
        roots.push(ok(root.value));
      }
    } else {
      roots.push(source);
    }
  }
  if (effective.HOME !== undefined || effective.XDG_STATE_HOME !== undefined) {
    const resolved = await findRoot(effective);
    if (resolved.ok) {
      roots.push(resolved);
    } else {
      roots.push(err("the daemon's default root could not be determined"));
    }
  }
  return roots;
}

/** The notify service can have loaded the outgoing build without having opened SQLite yet. */
async function daemonUnitRoots(input: {
  readonly systemdBooted?: string | undefined;
  readonly env: Environment;
  readonly systemctlFolders?: readonly string[] | undefined;
  readonly isFinal: boolean;
}): Promise<readonly Result<string, string>[]> {
  const program = systemctlIn(systemctlFolders({ named: input.systemctlFolders, env: input.env }));
  if (program === undefined) {
    if (entryAt(input.systemdBooted ?? SYSTEMD_BOOTED).kind !== "absent") {
      return [err("systemd is running but systemctl is unavailable")];
    }
    return [];
  }
  const [unit = "seatd.service"] = RESTARTED_UNITS;
  const service = { unit, env: input.env };
  const roots = await environmentRoots(await unitEnvironments(program, service), input.env.HOME);
  if (input.isFinal) {
    const state = await unitState(program, service);
    if (state.kind === "unreachable") {
      roots.push(err(state.reason));
    } else if (state.kind === "inactive" && state.state === "activating") {
      roots.push(err(`${unit} is still starting and may migrate the database`));
    }
  }
  return roots;
}

export type { UnitResult };
export { daemonUnitRoots, restartDaemonUnits };
