import { readLaunchRecordSync } from "../adapters/host-files/launch-witness-files.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { errorCode } from "./acp-error.policy.ts";
import { launchIdentityOf } from "./acp-launch-identity.policy.ts";
import { launchNameOfTask } from "./acp-launch-witness.policy.ts";
import type { CommandStopResult, CommandStopTarget, ConnectionLaunches } from "./acp-session-deps.types.ts";

const PROC_READ_IGNORED = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM", "ENOTDIR"]);
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86_400;
const MS_PER_SECOND = 1000;
/** What `ps`'s whole seconds and the shim's own start can differ by. */
const LAUNCH_SLACK_MS = 3000;
const DEFUNCT_STATE = /^Z/u;
const PS_ROW =
  /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<stat>\S+)\s+(?<etime>[\d:-]+)\s+(?<args>.*)$/u;
const ELAPSED = /^(?:(?:(?<days>\d+)-)?(?<hours>\d+):)?(?<minutes>\d+):(?<seconds>\d+)$/u;
const PS_COLUMNS = "pid=,ppid=,pgid=,stat=,etime=,args=";

/*
 * Stops a command `agy` runs, for a Desktop `stop_task`. Only the launch the connection's own witness recorded
 * (`acp-launch-witness.adapter.ts`)
 * is ever signalled: the process the shim witnessed, checked still to be under this process, still leading its own
 * group, and still alive. A task no launch of which was recorded is refused, never matched by its command line, so
 * no other session's command can be the one touched. A group whose shell exited but left its command running is
 * still signalled; a group whose members have all exited (state `Z`) answers "no longer running" and is signalled
 * not at all. On macOS, where a fully exited group refuses the signal with EPERM, the table is read again and the
 * answer is "no longer running" when nothing in the group still runs.
 */

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly state: string;
  /** How long the process has run, in seconds, when `ps` said. */
  readonly elapsedSeconds: number | undefined;
  readonly args: string;
}

type CommandGroup =
  | { readonly kind: "one"; readonly pgid: number }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous" };

interface StopPlace {
  /** The translator, under which a signalled process must run. */
  readonly rootPid: number;
  /** The launch witness's folder; none when launches are not witnessed. */
  readonly witnessDir: string | undefined;
  /** Where a stop says why it could say nothing, when a cause should be visible. */
  log?(line: string): void;
}

/** `ps`'s elapsed time, `[[dd-]hh:]mm:ss`, in seconds. */
function elapsedSecondsOf(etime: string): number | undefined {
  const fields = ELAPSED.exec(etime)?.groups;
  if (fields === undefined) {
    return undefined;
  }
  return (
    Number(fields.days ?? 0) * SECONDS_PER_DAY +
    Number(fields.hours ?? 0) * SECONDS_PER_HOUR +
    Number(fields.minutes) * SECONDS_PER_MINUTE +
    Number(fields.seconds)
  );
}

/** `ps -A -ww -o pid=,ppid=,pgid=,stat=,etime=,args=` output as rows; a line that is not one is left out. */
function processRowsOf(text: string): readonly ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of text.split("\n")) {
    const fields = PS_ROW.exec(line)?.groups;
    if (fields !== undefined) {
      rows.push({
        pid: Number(fields.pid),
        ppid: Number(fields.ppid),
        pgid: Number(fields.pgid),
        state: fields.stat ?? "",
        elapsedSeconds: elapsedSecondsOf(fields.etime ?? ""),
        args: fields.args ?? "",
      });
    }
  }
  return rows;
}

/** The pids under `rootPid`, itself left out. */
function descendantsOf(rows: readonly ProcessRow[], rootPid: number): ReadonlySet<number> {
  const found = new Set<number>([rootPid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of rows) {
      if (!found.has(row.pid) && found.has(row.ppid)) {
        found.add(row.pid);
        grew = true;
      }
    }
  }
  found.delete(rootPid);
  return found;
}

/** Whether every process in the group has ended; a group of them is signalled not at all. */
function groupIsGone(rows: readonly ProcessRow[], pgid: number): boolean {
  const members = rows.filter((row) => row.pgid === pgid);
  return members.length === 0 || members.every((row) => DEFUNCT_STATE.test(row.state));
}

/**
 * The process group of a witnessed launch: the recorded pid while it is still that process, under `rootPid`,
 * leading its own group, and not wholly exited. A pid whose process began after the record was written is another
 * process the number went to, and nothing is signalled.
 */
function witnessedGroupOf(
  rows: readonly ProcessRow[],
  launch: { readonly rootPid: number; readonly pid: number; readonly atMs: number; readonly nowMs: number },
): CommandGroup {
  const descendants = descendantsOf(rows, launch.rootPid);
  const row = rows.find((candidate) => candidate.pid === launch.pid);
  if (row !== undefined) {
    if (
      row.pgid !== row.pid ||
      row.elapsedSeconds === undefined ||
      !descendants.has(row.pid) ||
      launch.nowMs - row.elapsedSeconds * MS_PER_SECOND > launch.atMs + LAUNCH_SLACK_MS
    ) {
      return { kind: "none" };
    }
    if (groupIsGone(rows, row.pgid)) {
      return { kind: "none" };
    }
    return { kind: "one", pgid: row.pgid };
  }
  // The recorded shell exited but was reaped; its children keep its group. A live member of the witnessed group is
  // enough, and the group id is the recorded pid, which no live process can still lead.
  const members = rows.filter((candidate) => candidate.pgid === launch.pid);
  const liveMembers = members.filter(
    (member) => !DEFUNCT_STATE.test(member.state) && descendants.has(member.pid),
  );
  if (liveMembers.length > 0) {
    return { kind: "one", pgid: launch.pid };
  }
  return { kind: "none" };
}

async function processRows(): Promise<readonly ProcessRow[]> {
  const listing = Bun.spawn(["ps", "-A", "-ww", "-o", PS_COLUMNS], {
    env: stripChildCredentials(Bun.env),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(listing.stdout).text();
  await listing.exited;
  return processRowsOf(text);
}

function signalGroup(group: { readonly pgid: number }): CommandStopResult | Promise<CommandStopResult> {
  try {
    process.kill(-group.pgid, "SIGTERM");
    return { outcome: "stopped" };
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH") {
      return { outcome: "none" };
    }
    if (code !== "EPERM") {
      throw error;
    }
    // macOS refuses the signal to a fully exited group; read the table again before saying it is gone.
    return processRows().then((rows): CommandStopResult => {
      if (groupIsGone(rows, group.pgid)) {
        return { outcome: "none" };
      }
      throw error;
    });
  }
}

interface WitnessedLaunch {
  readonly pid: number;
  readonly atMs: number;
  readonly names: readonly string[];
}

/** The launch the connection witnessed, or the refusal reading its record produced. */
function witnessedLaunchOf(place: StopPlace, target: CommandStopTarget): CommandStopResult | WitnessedLaunch {
  const name = launchNameOfTask(target.taskId);
  if (name === undefined || place.witnessDir === undefined) {
    return { outcome: "unidentified" };
  }
  let record: ReturnType<typeof readLaunchRecordSync>;
  try {
    record = readLaunchRecordSync(place.witnessDir, name);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code !== undefined && PROC_READ_IGNORED.has(code)) {
      place.log?.(
        `seatd-pipe: the launch record for ${target.taskId} could not be read (${code}), so nothing is stopped`,
      );
      return { outcome: "unidentified" };
    }
    throw error;
  }
  if (record === undefined) {
    return { outcome: "unidentified" };
  }
  if (record === "ambiguous") {
    return { outcome: "ambiguous" };
  }
  const identity = launchIdentityOf(record.arrivals);
  if (identity.kind !== "one") {
    if (identity.kind === "ambiguous") {
      return { outcome: "ambiguous" };
    }
    return { outcome: "unidentified" };
  }
  return { pid: identity.pid, atMs: identity.atMs, names: record.names };
}

/** What stopping a command did: the witnessed group, or nothing when no launch of it was recorded. */
async function stopCommandUnder(place: StopPlace, target: CommandStopTarget): Promise<CommandStopResult> {
  const launch = witnessedLaunchOf(place, target);
  if ("outcome" in launch) {
    return launch;
  }
  const witness = { rootPid: place.rootPid, pid: launch.pid, atMs: launch.atMs, nowMs: Date.now() };
  const rows = await processRows();
  const group = witnessedGroupOf(rows, witness);
  if (group.kind !== "one") {
    return { outcome: group.kind };
  }
  // Nothing signals on a stale read: the table is read again and the same group must hold as witnessed.
  const freshRows = await processRows();
  const revalidated = witnessedGroupOf(freshRows, { ...witness, nowMs: Date.now() });
  if (revalidated.kind !== "one" || revalidated.pgid !== group.pgid) {
    if (revalidated.kind === "one") {
      // The group the witness recorded is not the group the table now shows; nothing is signalled.
      return { outcome: "none" };
    }
    return { outcome: revalidated.kind };
  }
  const result = await signalGroup(group);
  if (result.outcome === "stopped") {
    return { ...result, knownAs: launch.names };
  }
  return result;
}

/** The refusal a connection with no witness answers with: no launch of its is ever signalled. */
const unwitnessedCommandStops: ConnectionLaunches = {
  stopCommand: () => Promise.resolve({ outcome: "unidentified" }),
};

/** Command stops through the witness of one connection, and only it. */
function witnessLaunchesOf(place: StopPlace): ConnectionLaunches {
  return {
    stopCommand: (target: CommandStopTarget): Promise<CommandStopResult> => stopCommandUnder(place, target),
  };
}

export { unwitnessedCommandStops, witnessLaunchesOf };
