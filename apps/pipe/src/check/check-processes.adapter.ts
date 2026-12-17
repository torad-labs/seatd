import type { Delivery, ExactProcess } from "@seatd/host/process-signals.port";
import {
  folderNamesSync,
  linkTargetSync,
  readTextSync,
  realPathSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { hostSignals } from "../composition/platform.ts";
import { CHECK_RECORD_FLAG } from "./check-launch.policy.ts";
import { type ProcessRow, runAgentsOf, stillRunning, treeOf } from "./check-processes.policy.ts";
import {
  type EndedNow,
  goneOrLeft,
  KILL_SETTLE_MS,
  PS_COMMAND,
  processTable,
  processTableSync,
} from "./check-table.adapter.ts";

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
 * end it under them. The run's own agent is known while its recorder is its parent, before the run ends. Each process is
 * signalled as the life it was when the run first saw it, by its pid and start (the host's one process identity), so
 * a pid the system has since given to another process is never signalled. What runs under the translator's pid is the
 * run's only while that pid is still the translator: the program first seen there, as this process's own child, under
 * the same parent, and the life it was when the run started it. A forced end whose table cannot be read ends the
 * translator through its own handle, which names no other process, and of the rest only what the last reading showed,
 * each only as the life the run first saw.
 */

/** The translator as this process started it: its pid, and a kill that reaches it alone. */
interface Translator {
  readonly pid: number;
  kill(signal: "SIGKILL"): void;
}

const SWEEP_MS = 2000;
const TERM_GRACE_MS = 7000;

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

const PROC = "/proc";
const PID_NAME = /^\d+$/u;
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

/** The life of `pid` now, read once when the run first sees it; none when it has ended or cannot be read. */
function lifeNow(pid: number): ExactProcess | undefined {
  const life = hostSignals().lifeOf(pid);
  if (life.kind === "known") {
    return life.value;
  }
  return undefined;
}

/**
 * Sends `name` to one life, and answers what became of it; undefined when no life was read, and nothing is sent. One
 * already gone has nothing left to end; any other refusal is said.
 */
function signal(life: ExactProcess | undefined, name: string): Delivery | undefined {
  if (life === undefined) {
    return undefined;
  }
  const delivery = hostSignals().signal(life, name);
  if (delivery === "refused" || delivery === "unknown") {
    process.stderr.write(`seatd-pipe --check: ${name} to pid ${String(life.pid)} was ${delivery}\n`);
  }
  return delivery;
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

/** The life of each process the run saw, by its key, read when it was first seen. */
type Lives = ReadonlyMap<string, ExactProcess | undefined>;

/**
 * Kills each of `ours` that `rows` show still running as the process it was (the same pid and command line), each as
 * the life the run first saw (`lives`), so a pid that now names another process is never signalled: the last step of
 * every end.
 */
function killStillRunning(rows: readonly ProcessRow[], ours: readonly ProcessRow[], lives: Lives): void {
  for (const row of stillRunning(rows, ours)) {
    signal(lives.get(keyOf(row)), "SIGKILL");
  }
}

/** Ends the translator (`rootLife`), then everything of the run seen; answers what is still running after. */
async function endEverything(
  watch: {
    readonly rootLife: ExactProcess | undefined;
    readonly lives: Lives;
    sweep(): Promise<readonly ProcessRow[]>;
    seen(): readonly ProcessRow[];
  },
  exited: Promise<unknown>,
): Promise<readonly ProcessRow[]> {
  await watch.sweep();
  signal(watch.rootLife, "SIGTERM");
  const ended = await Promise.race([
    exited.then(() => "exited"),
    Bun.sleep(TERM_GRACE_MS).then(() => "late"),
  ]);
  if (ended === "late") {
    signal(watch.rootLife, "SIGKILL");
  }
  const rows = await watch.sweep();
  const ours = watch.seen();
  killStillRunning(rows, ours, watch.lives);
  await Bun.sleep(KILL_SETTLE_MS);
  return stillRunning(await processTable(), ours);
}

/**
 * Ends, the table unread, the translator through its handle, and of the rest what the last reading (`rows`) showed
 * running, each only as the life the run first saw, checked against its start as it is signalled; answers those not
 * known to be gone: killed but not confirmed ended, or never read as a life and so not signalled.
 */
function endUnread(
  root: Translator,
  known: {
    readonly rows: readonly ProcessRow[] | undefined;
    readonly ours: readonly ProcessRow[];
    readonly lives: Lives;
  },
): EndedNow {
  root.kill("SIGKILL");
  const shown = known.rows ?? [];
  const left = stillRunning(shown, known.ours).filter(
    (row) => row.pid !== root.pid && signal(known.lives.get(keyOf(row)), "SIGKILL") !== "gone",
  );
  return { left, isConfirmed: false, hasReading: known.rows !== undefined };
}

/**
 * Watches the processes under `root`, the translator, and those carrying `mark` in their environment, until `endAll`
 * or `endNow`. `agent` is the real path of the agent's program; `table` lists every process, `ps` unless given.
 */
function watchProcesses(
  root: Translator,
  input: { readonly mark: string; readonly agent: string; readonly table?: readonly string[] },
): ProcessWatch {
  const rootPid = root.pid;
  const known = new Map<number, ProcessRow>();
  const lives = new Map<string, ExactProcess | undefined>();
  const rootLife = lifeNow(rootPid);
  const runAgents = new Set<string>();
  let first: ProcessRow | undefined;
  let lastRows: readonly ProcessRow[] | undefined;
  const isAgent = (row: ProcessRow): boolean => isProgram(row, input.agent);
  const treeNow = (rows: readonly ProcessRow[]): readonly ProcessRow[] => {
    first ??= rows.find((row) => row.pid === rootPid && row.ppid === process.pid);
    if (first === undefined || (rootLife !== undefined && hostSignals().presenceOf(rootLife) !== "alive")) {
      return [];
    }
    return treeOf(rows, first);
  };
  const learn = (rows: readonly ProcessRow[]): void => {
    lastRows = rows;
    const marked = markedPids(input.mark);
    for (const row of [...treeNow(rows), ...rows.filter((one) => marked.has(one.pid))]) {
      known.set(row.pid, row);
      if (!lives.has(keyOf(row))) {
        lives.set(keyOf(row), lifeNow(row.pid));
      }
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
    return endEverything({ rootLife, lives, sweep, seen }, exited);
  };
  const read = (): readonly ProcessRow[] | undefined => processTableSync(table);
  const endNow = (): EndedNow => {
    clearInterval(timer);
    const rows = read();
    if (rows === undefined) {
      return endUnread(root, { rows: lastRows, ours: seen(), lives });
    }
    learn(rows);
    const ours = seen();
    killStillRunning(rows, ours, lives);
    return goneOrLeft(ours, read);
  };
  return { seen, endNow, endAll };
}

export type { ProcessWatch };
export { markedPids, watchProcesses };
