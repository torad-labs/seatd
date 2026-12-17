import { folderNamesSync, readTextSync } from "../adapters/host-files/check-files.adapter.ts";
import { stripChildCredentials } from "../child-credentials.policy.ts";
import { descendantsOf, type ProcessRow, processRowsOf, stillRunning } from "./check-processes.policy.ts";

/*
 * Everything a check run started, ended by pid and command line when the run ends, however it ends. The table is
 * read every few seconds while the run goes on, so a command whose parent already exited, and that the system gave
 * to another parent, is still known as ours. A command whose parent exits between two readings is never seen under
 * the translator, so the run also knows its own by the mark in their environment (`SEATD_AGENT_CHECK_RUN=<id>`),
 * which every process started under the translator inherits, read from Linux's `/proc/<pid>/environ`. On Linux, a
 * process that clears its environment and leaves the tree within one interval is the one still missed; on macOS,
 * which shows no other process's environment, any process that leaves the tree within one interval is.
 * Nothing is ended that was not seen under the translator or carrying the run's mark.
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

/** Watches the processes under `rootPid`, and those carrying `mark` in their environment, until `endAll`. */
function watchProcesses(rootPid: number, input: { readonly mark: string }): ProcessWatch {
  const known = new Map<number, ProcessRow>();
  const sweep = async (): Promise<readonly ProcessRow[]> => {
    const rows = await processTable();
    const marked = markedPids(input.mark);
    for (const row of [...descendantsOf(rows, rootPid), ...rows.filter((one) => marked.has(one.pid))]) {
      known.set(row.pid, row);
    }
    return rows;
  };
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
    signal(rootPid, "SIGTERM");
    const ended = await Promise.race([
      exited.then(() => "exited"),
      Bun.sleep(TERM_GRACE_MS).then(() => "late"),
    ]);
    if (ended === "late") {
      signal(rootPid, "SIGKILL");
    }
    const rows = await sweep();
    for (const row of stillRunning(rows, [...known.values()])) {
      signal(row.pid, "SIGKILL");
    }
    await Bun.sleep(KILL_SETTLE_MS);
    return stillRunning(await processTable(), [...known.values()]);
  };
  return { seen: () => [...known.values()], endAll };
}

export type { ProcessWatch };
export { watchProcesses };
