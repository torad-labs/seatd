import { isEndedState, signalOwnGroup } from "@seatd/host/_own-group";
import { codeOf } from "@seatd/protocol/thrown-error";
import { type End, own } from "./_acp-owned-processes.ts";

/*
 * What the operating system says of the shell jobs a product test started, and their end. Nothing here reads a
 * protocol frame: a job is alive when the process table lists a member of its group that has not ended
 * (`isEndedState`), and gone when it lists none. `ps -A -o pid=,pgid=,stat=` reads the same on Linux and macOS.
 *
 * Every group a test registers is killed when its end runs, whatever the test's outcome (`_acp-owned-processes.ts`),
 * and `leftBehind` names the groups still alive for the suite's last look. A group is the test's own only while one
 * of its members still runs a command line naming the test's own tree: a number the system has since given to a
 * stranger is never signalled and never counted.
 */

const NO_SUCH_PROCESS = "ESRCH";
const SPACES = /\s+/u;
const SETTLE_MS = 5000;
const SETTLE_STEP_MS = 20;

interface ProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly state: string;
}

/** The process table as `ps` prints it now. */
function processTable(): readonly ProcessRow[] {
  const listed = Bun.spawnSync(["ps", "-A", "-o", "pid=,pgid=,stat="], { stdout: "pipe", stderr: "pipe" });
  if (listed.exitCode !== 0) {
    throw new Error(`ps failed: ${listed.stderr.toString().trim()}`);
  }
  const rows: ProcessRow[] = [];
  for (const line of listed.stdout.toString().split("\n")) {
    const [pid, pgid, state] = line.trim().split(SPACES);
    if (pid !== undefined && pgid !== undefined && state !== undefined) {
      rows.push({ pid: Number(pid), pgid: Number(pgid), state });
    }
  }
  return rows;
}

function isLive(row: ProcessRow): boolean {
  return !isEndedState(row.state);
}

/**
 * Whether signal 0 says nobody is there, asked of a pid or, negated, of the group it leads: only ESRCH does, since a
 * refusal (EPERM) names a process that exists. One that ended and is not reaped yet is still there.
 */
function isAbsentBySignal(target: number): boolean {
  try {
    process.kill(target, 0);
    return false;
  } catch (error: unknown) {
    return codeOf(error) === NO_SUCH_PROCESS;
  }
}

/** The live members of the group `pgid` leads or led, by pid. */
function liveMembersOf(pgid: number): readonly number[] {
  return processTable()
    .filter((row) => row.pgid === pgid && isLive(row))
    .map((row) => row.pid);
}

function isGroupAlive(pgid: number): boolean {
  return liveMembersOf(pgid).length > 0;
}

/** Whether a member of the group still runs a command line naming `mark`, the tree of the test that started it. */
function isOwnGroup(pgid: number, mark: string): boolean {
  const listed = Bun.spawnSync(["ps", "-A", "-o", "pgid=,args="], { stdout: "pipe", stderr: "pipe" });
  if (listed.exitCode !== 0) {
    throw new Error(`ps failed: ${listed.stderr.toString().trim()}`);
  }
  return listed.stdout
    .toString()
    .split("\n")
    .some((line) => Number(line.trim().split(SPACES)[0]) === pgid && line.includes(mark));
}

/** Ends a whole group the test started; a group already gone, or no longer the test's, is left alone. */
function killGroup(pgid: number, mark: string): void {
  if (isOwnGroup(pgid, mark)) {
    signalOwnGroup(process, pgid, "SIGKILL");
  }
}

/** The groups this file's tests started and have not ended, for the suite's last look. */
const started = new Map<number, string>();

/**
 * Registers a group as the test's own, by the tree its command lines name: its end kills the group and waits for
 * the system to take it down, and the suite's last look counts it unless that end saw it gone.
 */
function ownGroup(pgid: number, mark: string): End {
  started.set(pgid, mark);
  return own(() => {
    killGroup(pgid, mark);
    // What was registered before the group, as its tree's removal, ends after it: only once nobody of the group is
    // left to write there again.
    const deadline = Date.now() + SETTLE_MS;
    while (isGroupAlive(pgid) && isOwnGroup(pgid, mark)) {
      if (Date.now() >= deadline) {
        return;
      }
      Bun.sleepSync(SETTLE_STEP_MS);
    }
    started.delete(pgid);
  });
}

export { isAbsentBySignal, isGroupAlive, liveMembersOf, ownGroup };
