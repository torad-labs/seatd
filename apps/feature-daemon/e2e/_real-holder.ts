import { onTestFinished } from "bun:test";
import { reapWithThisRun } from "@seatd/host/_holder-reaper";
import { hostFacts } from "#adapters/transcripts/_process-scope-fixtures.ts";

/*
 * The real terminal holder, `seatd-holder`, run from its source on a test's own root, beside the feature
 * daemon a test boots over the same root (20-terminal-holder.md section 8).
 */

const HOLDER_MAIN = `${import.meta.dir}/../../terminal-holder/src/main.ts`;
/** How long the holder has to say it listens, and a process to end once it is told to. */
const WAIT_MS = 8000;
/** How often a wait asks again. */
const POLL_MS = 20;
/** How long a process stopped by its identity has to end on SIGTERM before it is killed. */
const SAME_PROCESS_STOP_MS = 2000;

async function collect(
  stream: ReadableStream<Uint8Array>,
  sink: { text: string; wake(): void },
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    sink.text += decoder.decode(chunk, { stream: true });
    sink.wake();
  }
}

/** Signals `pid`. A process that ended a moment ago, as one its reaper just ended, has nothing left to signal. */
function signalIfThere(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  }
}

/** Test children must be reaped even when readiness or graceful termination times out. */
async function stopStartedHolder(holder: Bun.Subprocess<"ignore", "ignore", "pipe">): Promise<void> {
  if (holder.exitCode !== null) {
    await holder.exited;
    return;
  }
  holder.kill("SIGTERM");
  try {
    await within(holder.exited, "the holder to exit");
  } catch (gracefulError: unknown) {
    holder.kill("SIGKILL");
    try {
      await within(holder.exited, "the killed holder to exit");
    } catch (killError: unknown) {
      throw new Error(
        `the holder did not exit after SIGTERM (${String(gracefulError)}) or SIGKILL (${String(killError)})`,
        { cause: killError },
      );
    }
    process.stderr.write(
      `real-holder did not exit gracefully on SIGTERM (${String(gracefulError)}); killed with SIGKILL\n`,
    );
  }
}

function identityIn(pid: number, start: unknown): string {
  return `${pid}@${encodeURIComponent(JSON.stringify(start))}`;
}

/** One holder process on a root. */
export interface RealHolder {
  /** The holder's process. */
  readonly pid: number;
  /** The holder's log lines so far, which are JSON. */
  logs(): string;
  /** Ends this test's holder and waits for its exit, forcing it if a graceful stop times out. */
  stop(): Promise<void>;
}

/** Fails with `what` when `promise` has not settled in time. */
export function within<T>(promise: Promise<T>, what: string): Promise<T> {
  return new Promise<T>((settle: (value: T) => void, fail: (reason: Error) => void): void => {
    const timer = setTimeout((): void => fail(new Error(`timed out waiting for ${what}`)), WAIT_MS);
    promise.then(
      (value: T): void => {
        clearTimeout(timer);
        settle(value);
      },
      (reason: unknown): void => {
        clearTimeout(timer);
        fail(new Error(`failed waiting for ${what}: ${String(reason)}`));
      },
    );
  });
}

/**
 * Starts the holder on `root`, and settles once it logs that it listens. The holder ends when its test's cleanups run:
 * a test that throws before it stops its holder, or never reaches its own stop, would otherwise leave the holder
 * running, a child of nothing, once the test's process exits. A test that stops it sooner finds it already gone
 * then. Bun skips this cleanup when one registered before it fails, so the holder also has a reaper, which ends it
 * once the run's process has gone: no later than the end of the run, whatever way the test ends. It is for a test of a
 * file whose cases run one at a time, as every e2e file's do: Bun refuses onTestFinished inside a concurrent case.
 */
export async function startRealHolder(root: string): Promise<RealHolder> {
  const sink = { text: "", wake: (): void => undefined };
  const holder = Bun.spawn({
    cmd: [process.execPath, HOLDER_MAIN],
    env: Object.fromEntries([
      ["SEATD_ROOT", root],
      ["PATH", "/usr/bin:/bin"],
    ]),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });
  // The reaper first: were the cleanup refused, the holder would already have an owner.
  reapWithThisRun(holder);
  onTestFinished(() => stopStartedHolder(holder));
  const listening = new Promise<void>((settle: () => void): void => {
    sink.wake = (): void => {
      if (sink.text.includes("the holder is listening")) {
        settle();
      }
    };
  });
  void collect(holder.stderr, sink).catch((error: unknown) => {
    process.stderr.write(`real-holder stderr collector failed: ${String(error)}\n`);
  });
  try {
    await within(Promise.race([listening, holder.exited.then(() => undefined)]), "the holder to listen");
    if (holder.exitCode !== null) {
      throw new Error(`the holder exited ${holder.exitCode} before it listened: ${sink.text}`);
    }
  } catch (error) {
    await stopStartedHolder(holder);
    throw error;
  }
  return {
    pid: holder.pid,
    logs: (): string => sink.text,
    stop: (): Promise<void> => stopStartedHolder(holder),
  };
}

/**
 * The parent of a process, read through the host's own facts, and whether it leads a session of its own, as `ps`
 * marks one with `s` on Linux and macOS alike (neither prints a session's id there the same way).
 */
export async function lineageOf(
  pid: number,
): Promise<{ readonly parent: number; readonly isSessionLeader: boolean }> {
  const fact = hostFacts().fact(pid);
  if (fact.kind !== "known") {
    throw new Error(`process ${pid} has no lineage to read: ${fact.kind}`);
  }
  const shown = Bun.spawn(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  const [state] = await Promise.all([new Response(shown.stdout).text(), shown.exited]);
  return { parent: fact.value.parent, isSessionLeader: state.includes("s") };
}

/**
 * The running process at `pid`, named by its pid and start so a later process given the same pid is told apart from
 * it; undefined when no process runs there or the host will not say.
 */
export function identityOf(pid: number): string | undefined {
  const fact = hostFacts().fact(pid);
  if (fact.kind !== "known") {
    return undefined;
  }
  return identityIn(pid, fact.value.start);
}

/**
 * Whether the process `identityOf` named still runs: gone when no process has its pid or a later one does, and
 * unknown, never gone, when the host will not read the process at its pid.
 */
export function stateOfProcess(pid: number, identity: string): "running" | "gone" | "unknown" {
  const fact = hostFacts().fact(pid);
  if (fact.kind === "unreadable") {
    return "unknown";
  }
  if (fact.kind === "known" && identityIn(pid, fact.value.start) === identity) {
    return "running";
  }
  return "gone";
}

/**
 * Ends the process `identityOf` named, and only that process: each signal goes only while the process at its pid is
 * still that one, so a later process given its pid is never signalled, and one the host will not read is left alone.
 */
export async function stopSameProcess(pid: number, identity: string): Promise<void> {
  if (stateOfProcess(pid, identity) !== "running") {
    return;
  }
  signalIfThere(pid, "SIGTERM");
  const deadline = Date.now() + SAME_PROCESS_STOP_MS;
  while (stateOfProcess(pid, identity) === "running" && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
  if (stateOfProcess(pid, identity) === "running") {
    signalIfThere(pid, "SIGKILL");
  }
}

/** Whether a process of this pid still runs: the host reads it, and a zombie waiting to be reaped reads as absent. */
export function isRunning(pid: number): Promise<boolean> {
  return Promise.resolve(hostFacts().fact(pid).kind === "known");
}

/** Ends a holder this test did not start itself, such as one a daemon started, and waits until it is gone. */
export async function stopHolderProcess(pid: number): Promise<void> {
  if (!(await isRunning(pid))) {
    return;
  }
  process.kill(pid, "SIGTERM");
  try {
    await waitUntil(async () => !(await isRunning(pid)), `holder ${pid} to exit`);
  } catch (gracefulError: unknown) {
    if (await isRunning(pid)) {
      process.kill(pid, "SIGKILL");
    }
    try {
      await waitUntil(async () => !(await isRunning(pid)), `killed holder ${pid} to exit`);
    } catch (killError: unknown) {
      throw new Error(
        `holder ${pid} did not exit after SIGTERM (${String(gracefulError)}) or SIGKILL (${String(killError)})`,
        { cause: killError },
      );
    }
    process.stderr.write(
      `holder ${pid} did not exit gracefully on SIGTERM (${String(gracefulError)}); killed with SIGKILL\n`,
    );
  }
}

/** Settles once `condition` holds, asking again every little while, and fails with `what` past the wait. */
export function waitUntil(condition: () => Promise<boolean>, what: string): Promise<void> {
  return within(
    (async (): Promise<void> => {
      while (!(await condition())) {
        await Bun.sleep(POLL_MS);
      }
    })(),
    what,
  );
}
