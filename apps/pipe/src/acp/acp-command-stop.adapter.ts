import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import {
  type CommandGroup,
  commandGroupOf,
  descendantsOf,
  isGroupRunning,
  mayRunCommand,
  type ProcessRow,
  processRowsOf,
  witnessedGroupOf,
} from "./acp-command-stop.policy.ts";
import { errorCode } from "./acp-error.policy.ts";
import { launchNameOfTask, witnessedLaunchOf } from "./acp-launch-witness.policy.ts";
import type { CommandStop, CommandStopResult, CommandStopTarget } from "./acp-session-deps.types.ts";

const PROC_READ_IGNORED = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM", "ENOTDIR"]);

/*
 * Stops a command `agy` runs, for a Desktop `stop_task` (`acp-command-stop.policy.ts`): reads the process table, again
 * only when macOS refuses the signal, and signals the one command's own process group with SIGTERM. A task whose
 * launch the shim recorded (`acp-launch-witness.policy.ts`) is stopped by that record alone; any other by the exact
 * argv of this process's descendants that may be a shell running its command.
 */

interface StopPlace {
  /** The translator, under which a signalled process must run. */
  readonly rootPid: number;
  /** The launch witness's folder; none when launches are not witnessed. */
  readonly witnessDir: string | undefined;
}

async function argvOf(pid: number): Promise<readonly string[] | undefined> {
  try {
    const raw = await Bun.file(`/proc/${pid}/cmdline`).text();
    const parts = raw.split("\0");
    if (parts.at(-1) === "") {
      parts.pop();
    }
    return parts;
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && PROC_READ_IGNORED.has(code)) {
      return undefined;
    }
    throw error;
  }
}

async function processRows(): Promise<readonly ProcessRow[]> {
  const listing = Bun.spawn(["ps", "-A", "-ww", "-o", "pid=,ppid=,pgid=,etime=,stat=,args="], {
    env: stripChildCredentials(Bun.env),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(listing.stdout).text();
  await listing.exited;
  return processRowsOf(text);
}

/**
 * Signals the group, or says why not. macOS refuses (EPERM) a group whose processes have all exited and are not yet
 * reaped, which can happen between the reading of the process table and the signal: a group with nothing still
 * running in it has ended. A refusal while something in it still runs is an error.
 */
async function signalGroup(group: CommandGroup): Promise<CommandStop> {
  if (group.kind !== "one") {
    return group.kind;
  }
  try {
    process.kill(-group.pgid, "SIGTERM");
    return "stopped";
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH" || (code === "EPERM" && !isGroupRunning(await processRows(), group.pgid))) {
      return "none";
    }
    throw error;
  }
}

interface WitnessedGroup {
  readonly group: CommandGroup;
  readonly knownAs: readonly string[];
}

/** The group of the process the task was witnessed to launch; undefined when no launch of it was recorded. */
function witnessedGroup(
  rows: readonly ProcessRow[],
  place: StopPlace,
  taskId: string,
): WitnessedGroup | undefined {
  const name = launchNameOfTask(taskId);
  if (place.witnessDir === undefined || name === undefined) {
    return undefined;
  }
  const record = readLaunchRecordSync(place.witnessDir, name);
  const launch = witnessedLaunchOf(record?.text ?? "");
  if (record === undefined || launch === undefined) {
    return undefined;
  }
  const group = witnessedGroupOf(rows, {
    rootPid: place.rootPid,
    pid: launch.pid,
    atMs: record.atMs,
    nowMs: Date.now(),
  });
  return { group, knownAs: launch.names };
}

/** What stopping the command did: its witnessed process, or else the one shell alone running its command line. */
async function stopCommandUnder(place: StopPlace, target: CommandStopTarget): Promise<CommandStopResult> {
  const rows = await processRows();
  const witnessed = witnessedGroup(rows, place, target.taskId);
  if (witnessed !== undefined) {
    return { outcome: await signalGroup(witnessed.group), knownAs: witnessed.knownAs };
  }
  const { command } = target;
  if (command === undefined) {
    return { outcome: "none" };
  }
  const descendants = descendantsOf(rows, place.rootPid);
  const withArgv = await Promise.all(
    rows.map(async (row) => {
      if (!(descendants.has(row.pid) && mayRunCommand(row.args))) {
        return row;
      }
      return { ...row, argv: await argvOf(row.pid) };
    }),
  );
  return { outcome: await signalGroup(commandGroupOf(withArgv, place.rootPid, command)) };
}

export type { StopPlace };
export { stopCommandUnder };
