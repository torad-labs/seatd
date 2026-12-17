import { type End, endOwned, holdAtExit, own } from "./_acp-owned-processes.ts";

/*
 * What the operating system says of the shell jobs a product test started, and their end. Nothing here reads a
 * protocol frame: a job is alive when the process table lists a member of its group that is not a zombie, and gone
 * when it lists none. `ps -A -o pid=,pgid=,stat=` reads the same on Linux and macOS; a zombie (`Z`) has exited and
 * only waits to be reaped, so it counts as gone, and signal 0 is asked as a second witness that can only ever
 * confirm an end (a group with nobody in it answers ESRCH).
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
const OUTLAST_STEP_MS = 100;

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
  return !row.state.startsWith("Z");
}

function errorCodeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** Whether signal 0 says nobody is there: only ESRCH does, since a refusal (EPERM) names a process that exists. */
function isAbsentBySignal(target: number): boolean {
  try {
    process.kill(target, 0);
    return false;
  } catch (error: unknown) {
    if (errorCodeOf(error) === undefined) {
      throw error;
    }
    return errorCodeOf(error) === NO_SUCH_PROCESS;
  }
}

/** The live members of the group `pgid` leads or led, by pid. */
function liveMembersOf(pgid: number): readonly number[] {
  if (isAbsentBySignal(-pgid)) {
    return [];
  }
  return processTable()
    .filter((row) => row.pgid === pgid && isLive(row))
    .map((row) => row.pid);
}

function isGroupAlive(pgid: number): boolean {
  return liveMembersOf(pgid).length > 0;
}

function isPidAlive(pid: number): boolean {
  if (isAbsentBySignal(pid)) {
    return false;
  }
  return processTable().some((row) => row.pid === pid && isLive(row));
}

/** Which of `pids` the table lists now as running. */
function runningAmong(pids: readonly number[]): readonly number[] {
  const table = processTable();
  return pids.filter((pid) => table.some((row) => row.pid === pid && isLive(row)));
}

/**
 * Which of `pids` still run once `boundMs` has passed since this was asked; none, as soon as none does. The
 * processes are only looked at, never signalled.
 */
async function outlasting(pids: readonly number[], boundMs: number): Promise<readonly number[]> {
  const deadline = Date.now() + boundMs;
  let left = runningAmong(pids);
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(OUTLAST_STEP_MS);
    left = runningAmong(pids);
  }
  return left;
}

/** The group `pid` is in now, or none when the table does not list it. */
function groupOf(pid: number): number | undefined {
  return processTable().find((row) => row.pid === pid)?.pgid;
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
  if (!isOwnGroup(pgid, mark)) {
    return;
  }
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error: unknown) {
    if (errorCodeOf(error) !== NO_SUCH_PROCESS) {
      throw error;
    }
  }
}

/** The groups this file's tests started and have not ended, for the suite's last look. */
const started = new Map<number, string>();

/**
 * Registers a group as the test's own, by the tree its command lines name: its end kills the group and waits for
 * the system to take it down, and the suite's last look counts it.
 */
function ownGroup(pgid: number, mark: string): End {
  started.set(pgid, mark);
  const release = holdAtExit({ kind: "group", target: String(pgid), mark });
  return own(() => {
    killGroup(pgid, mark);
    release();
    // What was registered before the group, as its tree's removal, ends after it: only once nobody of the group is
    // left to write there again.
    const deadline = Date.now() + SETTLE_MS;
    while (isGroupAlive(pgid) && isOwnGroup(pgid, mark) && Date.now() < deadline) {
      Bun.sleepSync(SETTLE_STEP_MS);
    }
  });
}

/** Every registered group that still has a live member running the test's own command. */
function survivorsOf(): readonly number[] {
  return [...started]
    .filter(([pgid, mark]) => isGroupAlive(pgid) && isOwnGroup(pgid, mark))
    .map(([pgid]) => pgid);
}

/**
 * The groups left running once every end has run, for the suite's last look. A group killed a moment ago may still
 * be listed until the system has taken it down, so the look is repeated for a bounded while before it is believed.
 */
async function leftBehind(): Promise<readonly number[]> {
  const deadline = Date.now() + SETTLE_MS;
  let left = survivorsOf();
  while (left.length > 0 && Date.now() < deadline) {
    await Bun.sleep(SETTLE_STEP_MS);
    left = survivorsOf();
  }
  return left;
}

/**
 * A test file's last act (`afterAll`): ends what a test that never reached its `finally` left, then fails the file
 * when a launcher, translator, `agy` or job any test started is still running.
 */
async function endSuite(): Promise<void> {
  endOwned();
  const left = await leftBehind();
  if (left.length > 0) {
    throw new Error(`the tests left process groups running: ${left.join(", ")}`);
  }
}

export { endSuite, groupOf, isGroupAlive, isPidAlive, liveMembersOf, outlasting, ownGroup };
