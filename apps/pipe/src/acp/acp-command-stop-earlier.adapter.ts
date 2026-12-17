import { stripChildCredentials } from "../child-credentials.policy.ts";

/*
 * The proof the build before this one took of a launch, kept for the one launch that can have no better: a launch
 * whose shim could not reach this build's helper, because the file at the helper's path was replaced by that build
 * while the translator ran, and so wrote that build's arrival itself, `<pid> <seconds>` (`launchShimOf`,
 * `earlierArrivalOf`). That build would have stopped such a command, so this one does, by exactly what that build
 * asked and no less: the recorded pid is still a process under this translator, leads its own group, did not begin
 * after the second the record names (three seconds of slack for `ps`'s whole seconds), and its group still has a
 * process that has not exited; or, the recorded shell having been reaped, a process under this translator still runs
 * in the group it led. The table is read twice, as that build read it, and both readings must say so. Nothing more is
 * asked of the record: a second the clock has since been set back from is still the one its shell arrived in, and
 * every released build's shim wrote that second and no other number. What it answers is the process it saw in the
 * group, so the signal is sent through that process's life, read again then, and only while it is in the group.
 *
 * This is parentage and age, read from `ps`: weaker than the start a launch of this build is known by, which names
 * one life of a pid. It is never asked of a launch whose record has an arrival of this build's, and it answers only
 * that the launch may be signalled. That it has gone is never taken from here.
 */

const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
const SECONDS_PER_DAY = 86_400;
const MS_PER_SECOND = 1000;
/** What `ps`'s whole seconds and the shim's own second can differ by. */
const LAUNCH_SLACK_MS = 3000;
const DEFUNCT_STATE = /^Z/u;
const PS_ROW = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<pgid>\d+)\s+(?<stat>\S+)\s+(?<etime>[\d:-]+)\s/u;
const ELAPSED = /^(?:(?:(?<days>\d+)-)?(?<hours>\d+):)?(?<minutes>\d+):(?<seconds>\d+)$/u;
const PS_COLUMNS = "pid=,ppid=,pgid=,stat=,etime=,args=";

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly state: string;
  /** How long the process has run, in seconds, when `ps` said. */
  readonly elapsedSeconds: number | undefined;
}

/** A launch as the earlier build's shim recorded it, and the translator it must run under. */
interface EarlierLaunch {
  readonly rootPid: number;
  readonly pid: number;
  readonly atMs: number;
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

/** Whether a process of the group has not exited. */
function isGroupRunning(rows: readonly ProcessRow[], pgid: number): boolean {
  return rows.some((row) => row.pgid === pgid && !DEFUNCT_STATE.test(row.state));
}

/**
 * The process one reading of the table, made at `nowMs`, shows running in the group the launch's recorded pid led:
 * that shell itself while it leads the group, or, once it was reaped, a process under this translator still in it.
 * None when the reading does not show the launch so.
 */
function memberIn(
  rows: readonly ProcessRow[],
  launch: EarlierLaunch & { readonly nowMs: number },
): number | undefined {
  const descendants = descendantsOf(rows, launch.rootPid);
  const row = rows.find((candidate) => candidate.pid === launch.pid);
  if (row === undefined) {
    // The recorded shell exited and was reaped; its children keep its group, which no live process can still lead.
    return rows.find(
      (member) =>
        member.pgid === launch.pid && !DEFUNCT_STATE.test(member.state) && descendants.has(member.pid),
    )?.pid;
  }
  const isWitnessed =
    row.pgid === row.pid &&
    row.elapsedSeconds !== undefined &&
    descendants.has(row.pid) &&
    launch.nowMs - row.elapsedSeconds * MS_PER_SECOND <= launch.atMs + LAUNCH_SLACK_MS &&
    isGroupRunning(rows, row.pgid);
  if (!isWitnessed) {
    return undefined;
  }
  return row.pid;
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

/**
 * A process the earlier build's proof shows running in the launch's group, in two readings of the table one after the
 * other (the second's), or none where the proof does not hold. The group is signalled through that process
 * (`acp-command-stop.adapter.ts`), and only while that process is in it.
 */
async function earlierLaunchMemberOf(launch: EarlierLaunch): Promise<number | undefined> {
  const nowMs = Date.now();
  if (memberIn(await processRows(), { ...launch, nowMs }) === undefined) {
    return undefined;
  }
  const again = await processRows();
  return memberIn(again, { ...launch, nowMs: Date.now() });
}

export { earlierLaunchMemberOf };
