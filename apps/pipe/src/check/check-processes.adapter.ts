import type { ExactProcess } from "@seatd/host/process-signals.port";
import {
  folderNamesSync,
  linkTargetSync,
  readTextSync,
  realPathSync,
} from "../adapters/host-files/check-files.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { hostSignals } from "../composition/platform.ts";
import { CHECK_RECORD_FLAG } from "./check-launch.policy.ts";
import {
  descendantsOf,
  type ProcessRow,
  processRowsOf,
  runAgentsOf,
  stillRunning,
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
 * end it under them. The run's own agent is known while its recorder is its parent, before the run ends. Each process is
 * signalled as the life it was when the run first saw it, by its pid and start, so a pid the system has since given to
 * another process is never signalled.
 */

const SWEEP_MS = 2000;
const TERM_GRACE_MS = 7000;
const KILL_SETTLE_MS = 1000;

interface ProcessWatch {
  /** Every process seen under the translator so far. */
  seen(): readonly ProcessRow[];
  /** Ends the translator, then everything seen under it, and answers what is still running after. */
  endAll(exited: Promise<unknown>): Promise<readonly ProcessRow[]>;
}

async function processTable(): Promise<readonly ProcessRow[]> {
  const listing = Bun.spawn(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="], {
    env: stripChildCredentials(Bun.env),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(listing.stdout).text();
  await listing.exited;
  return processRowsOf(text);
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

/** Sends `name` to one life. One already gone has nothing left to end; any other refusal is said. */
function signal(life: ExactProcess | undefined, name: string): void {
  if (life === undefined) {
    return;
  }
  const delivery = hostSignals().signal(life, name);
  if (delivery === "refused" || delivery === "unknown") {
    process.stderr.write(`seatd-pipe --check: ${name} to pid ${String(life.pid)} was ${delivery}\n`);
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
 * Watches the processes under `rootPid`, and those carrying `mark` in their environment, until `endAll`. `agent` is
 * the real path of the agent's program.
 */
function watchProcesses(
  rootPid: number,
  input: { readonly mark: string; readonly agent: string },
): ProcessWatch {
  const known = new Map<number, ProcessRow>();
  /** The life of each process seen, by its key, read when it was first seen. */
  const lives = new Map<string, ExactProcess | undefined>();
  const rootLife = lifeNow(rootPid);
  const runAgents = new Set<string>();
  const isAgent = (row: ProcessRow): boolean => isProgram(row, input.agent);
  const sweep = async (): Promise<readonly ProcessRow[]> => {
    const rows = await processTable();
    const marked = markedPids(input.mark);
    for (const row of [...descendantsOf(rows, rootPid), ...rows.filter((one) => marked.has(one.pid))]) {
      known.set(row.pid, row);
      if (!lives.has(keyOf(row))) {
        lives.set(keyOf(row), lifeNow(row.pid));
      }
    }
    for (const row of runAgentsOf(rows, { recorderWord: CHECK_RECORD_FLAG, isAgent })) {
      runAgents.add(keyOf(row));
    }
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
  const endAll = async (exited: Promise<unknown>): Promise<readonly ProcessRow[]> => {
    clearInterval(timer);
    await sweep();
    signal(rootLife, "SIGTERM");
    const ended = await Promise.race([
      exited.then(() => "exited"),
      Bun.sleep(TERM_GRACE_MS).then(() => "late"),
    ]);
    if (ended === "late") {
      signal(rootLife, "SIGKILL");
    }
    const rows = await sweep();
    const ours = [...known.values()].filter(isRuns);
    for (const row of stillRunning(rows, ours)) {
      signal(lives.get(keyOf(row)), "SIGKILL");
    }
    await Bun.sleep(KILL_SETTLE_MS);
    return stillRunning(await processTable(), ours);
  };
  return { seen: () => [...known.values()].filter(isRuns), endAll };
}

export type { ProcessWatch };
export { watchProcesses };
