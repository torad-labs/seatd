import { stripChildCredentials } from "../child-credentials.policy.ts";
import { checkEnvOf, variablesOf } from "./check-env.policy.ts";
import { type ProcessRow, processRowsOf, stillRunning } from "./check-processes.policy.ts";

/*
 * The process table a check run reads, from `ps`: while the run goes on, without blocking; and at once, for an end
 * that cannot wait on the event loop, where each read is bounded, so that end always comes back. Which life of a pid
 * a row is, is the host's one process identity's to say (`check-processes.adapter.ts`), never read here.
 */

/** How long killed processes are given to go before what still runs is named. */
const KILL_SETTLE_MS = 1000;
/** How often an end that cannot wait on the event loop reads the table again while what it killed goes. */
const KILL_LOOK_MS = 20;
/** How long an end that cannot wait gives one read of the table before it takes the table as unreadable. */
const TABLE_READ_MS = 3000;
const PS_COMMAND: readonly string[] = ["ps", "-A", "-ww", "-o", "pid=,ppid=,args="];
/** How often the table is read while a run goes on. */
const SWEEP_MS = 2000;

/** What an end that cannot wait left. */
interface EndedNow {
  /** What still runs; when the table could not be read, what the last reading showed running, ended unconfirmed. */
  readonly left: readonly ProcessRow[];
  /** Whether the table was read at the end, so that `left` is known to be all that still runs. */
  readonly isConfirmed: boolean;
  /** Whether any reading of the table had finished by the end, so that something of the run was known by it. */
  readonly hasReading: boolean;
}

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

/** The table read while the run goes on. A listing that failed is no table: an empty one would say nothing runs. */
async function processTable(command: readonly string[] = PS_COMMAND): Promise<readonly ProcessRow[]> {
  const listing = Bun.spawn([...command], {
    env: variablesOf(checkEnvOf(stripChildCredentials(Bun.env))),
    stdout: "pipe",
    stderr: "ignore",
  });
  const text = await new Response(listing.stdout).text();
  const code = await listing.exited;
  if (code !== 0) {
    throw new Error(`the process table could not be read: ${command.join(" ")} exited ${String(code)}`);
  }
  return processRowsOf(text);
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
      return { left, isConfirmed: true, hasReading: true };
    }
    Bun.sleepSync(KILL_LOOK_MS);
    rows = read();
  }
  return { left, isConfirmed: false, hasReading: true };
}

/** Reads the table with `sweep` every interval until the timer is cleared, saying any reading that fails. */
function sweepEvery(sweep: () => Promise<unknown>): ReturnType<typeof setInterval> {
  return setInterval(() => {
    sweep().then(
      () => undefined,
      (error: unknown) =>
        process.stderr.write(`seatd-pipe --check: reading the process table: ${String(error)}\n`),
    );
  }, SWEEP_MS);
}

export type { EndedNow };
export { goneOrLeft, KILL_SETTLE_MS, PS_COMMAND, processTable, processTableSync, sweepEvery };
