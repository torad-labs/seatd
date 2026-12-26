import type { Delivery, ExactProcess, ProcessSignals } from "@seatd/host/process-signals.port";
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
  sweepEvery,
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
 * signalled as its life, by its pid and start (the host's one process identity), so a pid the system has since given
 * to another process is never signalled; a life the host could not read is read again at each later reading that still
 * shows the process, and nothing is signalled by a bare pid. The translator is this process's own child, so it is
 * ended through its handle, which names it and no other process until it is reaped. What runs under the translator's
 * pid is the run's until the translator is proven ended: its handle has exited, or its life reads gone. A presence the
 * host cannot say proves nothing, so the tree is still read. A forced end whose table cannot be read ends the
 * translator through its handle, and of the rest only what the last reading showed, each only as its life.
 */

/** The translator as this process started it: its pid, whether its handle has exited, and a kill reaching it alone. */
interface Translator {
  readonly pid: number;
  /** Its exit code once this process has reaped it, else null. */
  readonly exitCode: number | null;
  /** The signal that ended it once this process has reaped it, else null. */
  readonly signalCode: string | number | null;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

const TERM_GRACE_MS = 7000;

interface ProcessWatch {
  /** Every process seen under the translator so far. */
  seen(): readonly ProcessRow[];
  /** Every process of the run that runs now, from a reading of its own. */
  running(): Promise<readonly ProcessRow[]>;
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

/** The life of `pid` now; none when it has ended or cannot be read, and then it is read again at the next reading. */
function lifeNow(signals: ProcessSignals, pid: number): ExactProcess | undefined {
  const life = signals.lifeOf(pid);
  if (life.kind === "known") {
    return life.value;
  }
  return undefined;
}

/**
 * Sends `name` to one life, and answers what became of it; undefined when no life was read, and nothing is sent. One
 * already gone has nothing left to end; any other refusal is said.
 */
function signal(signals: ProcessSignals, life: ExactProcess | undefined, name: string): Delivery | undefined {
  if (life === undefined) {
    return undefined;
  }
  const delivery = signals.signal(life, name);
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

/** How the run signals what it saw: the host's process reads, and the life of each process by its key. */
interface Lives {
  readonly signals: ProcessSignals;
  readonly of: Map<string, ExactProcess | undefined>;
}

/** Kills `row` as its life, and answers what became of it; undefined when its life was never read, and none is sent. */
function killAsLife(lives: Lives, row: ProcessRow): Delivery | undefined {
  return signal(lives.signals, lives.of.get(keyOf(row)), "SIGKILL");
}

/**
 * Kills each of `ours` that `rows` show still running as the process it was (the same pid and command line), each as
 * its life (`lives`), so a pid that now names another process is never signalled: the last step of every end.
 */
function killStillRunning(rows: readonly ProcessRow[], ours: readonly ProcessRow[], lives: Lives): void {
  for (const row of stillRunning(rows, ours)) {
    killAsLife(lives, row);
  }
}

/** Reads again each unread life of a process the run saw, where `rows` still show it, under the translator or not. */
function readUnread(rows: readonly ProcessRow[], lives: Lives): void {
  for (const row of rows) {
    if (lives.of.has(keyOf(row)) && lives.of.get(keyOf(row)) === undefined) {
      lives.of.set(keyOf(row), lifeNow(lives.signals, row.pid));
    }
  }
}

/** Whether the translator is proven ended: its handle has exited, or its life reads gone; unknown proves nothing. */
function hasEnded(root: Translator, life: ExactProcess | undefined, signals: ProcessSignals): boolean {
  if (root.exitCode !== null || root.signalCode !== null) {
    return true;
  }
  return life !== undefined && signals.presenceOf(life) === "gone";
}

/** What an end needs of the watch: the readings of the table, new and `last`, and what of the run they showed. */
interface Watched {
  readonly root: Translator;
  readonly lives: Lives;
  sweep(): Promise<readonly ProcessRow[]>;
  seen(): readonly ProcessRow[];
  last(): readonly ProcessRow[] | undefined;
}

/** Ends the translator through its handle, then everything of the run seen; answers what is still running after. */
async function endEverything(watch: Watched, exited: Promise<unknown>): Promise<readonly ProcessRow[]> {
  await watch.sweep();
  watch.root.kill("SIGTERM");
  const ended = await Promise.race([
    exited.then(() => "exited"),
    Bun.sleep(TERM_GRACE_MS).then(() => "late"),
  ]);
  if (ended === "late") {
    watch.root.kill("SIGKILL");
  }
  const rows = await watch.sweep();
  const ours = watch.seen();
  killStillRunning(rows, ours, watch.lives);
  await Bun.sleep(KILL_SETTLE_MS);
  return stillRunning(await processTable(), ours);
}

/**
 * Ends, the table unread, the translator through its handle, and of the rest what the last reading (`rows`) showed
 * running, each only as its life, checked against its start as it is signalled; answers those not known to be gone:
 * killed but not confirmed ended, or never read as a life and so not signalled.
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
    (row) => row.pid !== root.pid && killAsLife(known.lives, row) !== "gone",
  );
  return { left, isConfirmed: false, hasReading: known.rows !== undefined };
}

/** Ends everything of the run, by what the last reading showed when the table cannot be read any more. */
async function endInOrder(watch: Watched, exited: Promise<unknown>): Promise<readonly ProcessRow[]> {
  try {
    return await endEverything(watch, exited);
  } catch (error: unknown) {
    process.stderr.write(`seatd-pipe --check: ending the run: ${String(error)}\n`);
    return endUnread(watch.root, { rows: watch.last(), ours: watch.seen(), lives: watch.lives }).left;
  }
}

/**
 * What a run's processes are watched by: the `mark` in their environment, the real path of the `agent`'s program, the
 * `table` command that lists every process (`ps` unless given), and the `signals` that read and signal processes by
 * their lives (the host's unless given).
 */
interface WatchInput {
  readonly mark: string;
  readonly agent: string;
  readonly table?: readonly string[];
  readonly signals?: ProcessSignals;
}

/**
 * Watches the processes under `root`, the translator, and those carrying `input.mark` in their environment, until
 * `endAll` or `endNow`.
 */
function watchProcesses(root: Translator, input: WatchInput): ProcessWatch {
  const rootPid = root.pid;
  const signals = input.signals ?? hostSignals();
  const known = new Map<number, ProcessRow>();
  const of = new Map<string, ExactProcess | undefined>();
  const lives: Lives = { signals, of };
  let rootLife = lifeNow(signals, rootPid);
  const runAgents = new Set<string>();
  let first: ProcessRow | undefined;
  let lastRows: readonly ProcessRow[] | undefined;
  const isAgent = (row: ProcessRow): boolean => isProgram(row, input.agent);
  const treeNow = (rows: readonly ProcessRow[]): readonly ProcessRow[] => {
    first ??= rows.find((row) => row.pid === rootPid && row.ppid === process.pid);
    if (first === undefined || hasEnded(root, rootLife, signals)) {
      return [];
    }
    rootLife ??= lifeNow(signals, rootPid);
    return treeOf(rows, first);
  };
  const learn = (rows: readonly ProcessRow[]): void => {
    lastRows = rows;
    const marked = markedPids(input.mark);
    for (const row of [...treeNow(rows), ...rows.filter((one) => marked.has(one.pid))]) {
      known.set(row.pid, row);
      if (!of.has(keyOf(row))) {
        of.set(keyOf(row), undefined);
      }
    }
    readUnread(rows, lives);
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
  const timer = sweepEvery(sweep);
  const seen = (): readonly ProcessRow[] => [...known.values()].filter(isRuns);
  const endAll = (exited: Promise<unknown>): Promise<readonly ProcessRow[]> => {
    clearInterval(timer);
    return endInOrder({ root, lives, sweep, seen, last: () => lastRows }, exited);
  };
  const running = async (): Promise<readonly ProcessRow[]> => stillRunning(await sweep(), seen());
  const read = (): readonly ProcessRow[] | undefined => processTableSync(table);
  const endNow = (): EndedNow => {
    clearInterval(timer);
    const rows = read();
    if (rows === undefined) {
      return endUnread(root, { rows: lastRows, ours: seen(), lives });
    }
    learn(rows);
    const ours = seen();
    root.kill("SIGKILL");
    killStillRunning(rows, ours, lives);
    return goneOrLeft(ours, read);
  };
  return { seen, running, endNow, endAll };
}

export type { ProcessWatch };
export { markedPids, watchProcesses };
