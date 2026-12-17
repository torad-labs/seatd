import {
  folderNamesSync,
  linkTargetSync,
  readTextSync,
  realPathSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { checkEnvOf, variablesOf } from "./check-env.policy.ts";
import { CHECK_RECORD_FLAG } from "./check-launch.policy.ts";
import {
  type ProcessRow,
  processRowsOf,
  runAgentsOf,
  stillRunning,
  treeOf,
} from "./check-processes.policy.ts";

/*
 * Everything a check run started, ended by pid and command line when the run ends, however it ends. The table is
 * read every few seconds while the run goes on, so a command whose parent already exited, and that the system gave
 * to another parent, is still known as ours. A command whose parent exits between two readings is never seen under
 * the translator, so the run also knows its own by the mark in their environment (`SEATD_AGENT_CHECK_RUN=<id>`),
 * which every process started under the translator inherits, read from Linux's `/proc/<pid>/environ`. On Linux, a
 * process that clears its environment and leaves the tree within one interval is the one still missed; on macOS,
 * which shows no other process's environment, any process that leaves the tree within one interval is.
 * Nothing is ended that was not seen under the translator or carrying the run's mark. Nor is a process of the
 * agent's own program that the run's recorder did not start: an agent may start a server of its own that other
 * sessions then share, which carries the mark and may sit under the translator while it starts, and ending it would
 * end it under them. The run's own agent is known while its recorder is its parent, before the run ends. What runs
 * under the translator's pid is the run's only while that pid is still the translator: the program first seen there,
 * as this process's own child, and, on Linux, started when the translator was.
 */

const SWEEP_MS = 2000;
const TERM_GRACE_MS = 7000;
const KILL_SETTLE_MS = 1000;
/** How often an end that cannot wait on the event loop reads the table again while what it killed goes. */
const KILL_LOOK_MS = 20;
/** How long an end that cannot wait gives one read of the table before it takes the table as unreadable. */
const TABLE_READ_MS = 3000;

/** What an end that cannot wait left. */
interface EndedNow {
  /** What still runs; when the table could not be read, what the last reading showed running, ended unconfirmed. */
  readonly left: readonly ProcessRow[];
  /** Whether the table was read, so that `left` is known to be all that still runs. */
  readonly isConfirmed: boolean;
}

interface ProcessWatch {
  /** Every process seen under the translator so far. */
  seen(): readonly ProcessRow[];
  /**
   * Ends at once, without the event loop, every process of the run seen so far or under the translator now; answers
   * those still running after, for a forced end that cannot wait.
   */
  endNow(): EndedNow;
  /** Ends the translator, then everything seen under it, and answers what is still running after. */
  endAll(exited: Promise<unknown>): Promise<readonly ProcessRow[]>;
}

const PS_COMMAND: readonly string[] = ["ps", "-A", "-ww", "-o", "pid=,ppid=,args="];

/**
 * The table read at once by `command`, for an end that cannot wait: undefined when it could not be read, its program
 * failing or not answering within `TABLE_READ_MS`, after which it is killed, so the end always comes back.
 */
function processTableSync(command: readonly string[]): readonly ProcessRow[] | undefined {
  try {
    const listing = Bun.spawnSync([...command], {
      env: variablesOf(checkEnvOf(stripChildCredentials(Bun.env))),
      stdout: "pipe",
      stderr: "ignore",
      timeout: TABLE_READ_MS,
      killSignal: "SIGKILL",
    });
    if (!listing.success) {
      return undefined;
    }
    return processRowsOf(listing.stdout.toString());
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe --check: the process table could not be read: ${String(error)}\n`);
    return undefined;
  }
}

async function processTable(command: readonly string[] = PS_COMMAND): Promise<readonly ProcessRow[]> {
  const listing = Bun.spawn([...command], {
    env: variablesOf(checkEnvOf(stripChildCredentials(Bun.env))),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(listing.stdout).text();
  await listing.exited;
  return processRowsOf(text);
}

const PROC = "/proc";
const PID_NAME = /^\d+$/u;
/** Where a process's start time is among the fields of `/proc/<pid>/stat` that follow its command's name. */
const START_FIELD = 19;
/** What Linux adds to a process's executable once the file it ran was replaced. */
const REPLACED_SUFFIX = / \(deleted\)$/u;

/** The pids whose environment holds `mark`, read from `/proc` where there is one. */
function markedOnLinux(mark: string): ReadonlySet<number> {
  const marked = new Set<number>();
  for (const name of (folderNamesSync(PROC) ?? []).filter((one) => PID_NAME.test(one))) {
    if (readTextSync(`${PROC}/${name}/environ`)?.split("\0").includes(mark) === true) {
      marked.add(Number(name));
    }
  }
  return marked;
}

/**
 * The pids of every process carrying the run's mark in its environment, where the system shows environments. macOS
 * shows no other process's environment (`ps -E` prints none), so there the tree alone is known, read every interval.
 */
function markedPids(mark: string): ReadonlySet<number> {
  if (readTextSync(`${PROC}/self/environ`) === undefined) {
    return new Set<number>();
  }
  return markedOnLinux(mark);
}

function signal(pid: number, name: string): void {
  try {
    process.kill(pid, name);
  } catch (error: unknown) {
    // Already gone between the reading and the signal: nothing is left to end.
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

/**
 * Whether `row` runs the program at `agent` (a real path): by its executable where the system shows it (as it was
 * before an update replaced it, too), else by its command's first word.
 */
function isProgram(row: ProcessRow, agent: string): boolean {
  const shown = linkTargetSync(`${PROC}/${String(row.pid)}/exe`)?.replace(REPLACED_SUFFIX, "");
  const executable = shown ?? row.args.split(" ")[0] ?? "";
  const name = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
  return realPathSync(executable) === agent || name(executable) === name(agent);
}

/** The key of a process: its pid and its command line, so a pid given to another program is not taken for it. */
function keyOf(row: ProcessRow): string {
  return `${String(row.pid)} ${row.args}`;
}

/**
 * Kills each of `ours` that `rows` show still running as the process it was (the same pid and command line), so a pid
 * that now names another program is never signalled: the last step of every end.
 */
function killStillRunning(rows: readonly ProcessRow[], ours: readonly ProcessRow[]): void {
  for (const row of stillRunning(rows, ours)) {
    signal(row.pid, "SIGKILL");
  }
}

/** Ends the translator at `rootPid`, then everything of the run seen; answers what is still running after. */
async function endEverything(
  watch: {
    readonly rootPid: number;
    sweep(): Promise<readonly ProcessRow[]>;
    seen(): readonly ProcessRow[];
  },
  exited: Promise<unknown>,
): Promise<readonly ProcessRow[]> {
  await watch.sweep();
  signal(watch.rootPid, "SIGTERM");
  const ended = await Promise.race([
    exited.then(() => "exited"),
    Bun.sleep(TERM_GRACE_MS).then(() => "late"),
  ]);
  if (ended === "late") {
    signal(watch.rootPid, "SIGKILL");
  }
  const rows = await watch.sweep();
  const ours = watch.seen();
  killStillRunning(rows, ours);
  await Bun.sleep(KILL_SETTLE_MS);
  return stillRunning(await processTable(), ours);
}

/**
 * Waits, without the event loop, for `ours` to go once killed, for at most the settle; answers those still running,
 * unconfirmed when a read of the table fails part way.
 */
function goneOrLeft(ours: readonly ProcessRow[], read: () => readonly ProcessRow[] | undefined): EndedNow {
  const deadline = Date.now() + KILL_SETTLE_MS;
  let left = ours;
  let rows = read();
  while (rows !== undefined) {
    left = stillRunning(rows, left);
    if (left.length === 0 || Date.now() >= deadline) {
      return { left, isConfirmed: true };
    }
    Bun.sleepSync(KILL_LOOK_MS);
    rows = read();
  }
  return { left, isConfirmed: false };
}

/** When the process at `pid` started, from Linux's `/proc/<pid>/stat`; undefined where the system does not show it. */
function startOf(pid: number): string | undefined {
  const stat = readTextSync(`${PROC}/${String(pid)}/stat`);
  // The fields after the command's name, which may hold spaces and parentheses, start at the third.
  return stat?.slice(stat.lastIndexOf(")") + 2).split(" ")[START_FIELD];
}

/**
 * Watches the processes under `rootPid`, and those carrying `mark` in their environment, until `endAll`. `agent` is
 * the real path of the agent's program; `table` is the command that lists every process, `ps` unless given.
 */
function watchProcesses(
  rootPid: number,
  input: { readonly mark: string; readonly agent: string; readonly table?: readonly string[] },
): ProcessWatch {
  const known = new Map<number, ProcessRow>();
  const runAgents = new Set<string>();
  const started = startOf(rootPid);
  let root: ProcessRow | undefined;
  let lastRows: readonly ProcessRow[] = [];
  const isAgent = (row: ProcessRow): boolean => isProgram(row, input.agent);
  const treeNow = (rows: readonly ProcessRow[]): readonly ProcessRow[] => {
    root ??= rows.find((row) => row.pid === rootPid && row.ppid === process.pid);
    if (root === undefined || startOf(rootPid) !== started) {
      return [];
    }
    return treeOf(rows, root);
  };
  const learn = (rows: readonly ProcessRow[]): void => {
    lastRows = rows;
    const marked = markedPids(input.mark);
    for (const row of [...treeNow(rows), ...rows.filter((one) => marked.has(one.pid))]) {
      known.set(row.pid, row);
    }
    for (const row of runAgentsOf(rows, { recorderWord: CHECK_RECORD_FLAG, isAgent })) {
      runAgents.add(keyOf(row));
    }
  };
  const table = input.table ?? PS_COMMAND;
  const sweep = async (): Promise<readonly ProcessRow[]> => {
    const rows = await processTable(table);
    learn(rows);
    return rows;
  };
  const isRuns = (row: ProcessRow): boolean => !isAgent(row) || runAgents.has(keyOf(row));
  const timer = setInterval(() => {
    sweep().then(
      () => undefined,
      (error: unknown) =>
        process.stderr.write(`seatd-pipe --check: reading the process table: ${String(error)}\n`),
    );
  }, SWEEP_MS);
  const seen = (): readonly ProcessRow[] => [...known.values()].filter(isRuns);
  const endAll = (exited: Promise<unknown>): Promise<readonly ProcessRow[]> => {
    clearInterval(timer);
    return endEverything({ rootPid, sweep, seen }, exited);
  };
  const read = (): readonly ProcessRow[] | undefined => processTableSync(table);
  const endNow = (): EndedNow => {
    clearInterval(timer);
    const rows = read();
    if (rows === undefined) {
      // The table cannot be read now: what the last reading showed running is ended, its end unconfirmed.
      const ours = stillRunning(lastRows, seen());
      killStillRunning(lastRows, ours);
      return { left: ours, isConfirmed: false };
    }
    learn(rows);
    const ours = seen();
    killStillRunning(rows, ours);
    return goneOrLeft(ours, read);
  };
  return { seen, endNow, endAll };
}

export type { EndedNow, ProcessWatch };
export { markedPids, processTable, watchProcesses };
