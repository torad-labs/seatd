import { stripChildCredentials } from "../child-credentials.policy.ts";
import { descendantsOf, type ProcessRow, processRowsOf, stillRunning } from "./check-processes.policy.ts";

/*
 * Everything a check run started, ended by pid and command line when the run ends, however it ends. The table is
 * read every few seconds while the run goes on, so a command whose parent already exited, and that the system gave
 * to another parent, is still known as ours. Nothing is ended that was not seen under the translator.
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

/** Watches the processes under `rootPid` until `endAll`. */
function watchProcesses(rootPid: number): ProcessWatch {
  const known = new Map<number, ProcessRow>();
  const sweep = async (): Promise<readonly ProcessRow[]> => {
    const rows = await processTable();
    for (const row of descendantsOf(rows, rootPid)) {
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
