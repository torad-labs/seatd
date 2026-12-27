import { describe, expect, test } from "bun:test";
import { type ControlOutcome, runControlCommand } from "./run-control-command.ts";

/** The most output a command may write; the adapter kills a command past it. */
const CAP = 262_144;
/** How far past the cap a flood writes: a quarter of it. */
const OVERSHOOT_BYTES = 65_536;
const FLOOD_BYTES: number = CAP + OVERSHOOT_BYTES;
/** Whether a flood is cut short is a race with the command's own exit, so each case runs many times. */
const RACE_RUNS = 40;
/**
 * What each command of a race case is allowed before the adapter kills it. The runs of a case start
 * together, so on a loaded host one can wait for a long time to get its turn, and a kill at the
 * timeout would be read as the cap's kill.
 */
const RACE_COMMAND_TIMEOUT_MS = 30_000;
/**
 * A race case starts three processes per run, so its time is set by how fast this host spawns them.
 * At a load average of 107 on 16 threads, 40 runs took past Bun's default 5 s. The budget is one
 * second a run, well under the 5 s timeout each run's command has of its own.
 */
const RACE_RUN_BUDGET_MS = 1000;
const RACE_CASE_TIMEOUT_MS: number = RACE_RUNS * RACE_RUN_BUDGET_MS;
/**
 * A background process holds the output pipe open for 12 s, and the capture must be given up at the 2 s drain
 * deadline after the command exits, well before the pipe closes. The time is taken from the shell's last act before
 * its exit, writing the background process's pid, so the time the host takes to start the shell is left out. The
 * bound leaves 4 s past the deadline: at a load near 145, the command's exit was seen over a second late, and the
 * pipe closed inside a 3 s hold before the deadline ran out. No lower bound is set: the clock starts at the pid's
 * write, not when the adapter sees the exit, which a loaded host delays by an amount no test can know, so a lower
 * bound would pass a deadline cut short by that delay.
 */
const BACKGROUND_HOLD_SECONDS = 12;
const DRAIN_DEADLINE_MS = 2000;
const GIVEN_UP_AFTER_EXIT_WITHIN_MS = 6000;
const BACKGROUND_PIPE_CASE_TIMEOUT_MS = 20_000;
/** A command killed at its 200 ms timeout is reported well before the 10 s its `sleep` would take. */
const KILLED_COMMAND_REPORTED_WITHIN_MS = 2000;

const KILLED_BY_CAP = "killed by SIGKILL";
const INCOMPLETE_PAST_CAP = "incomplete at exit code 0, past the cap";

type Stream = "stdout" | "stderr";

/** A shell command that writes `bytes` bytes to one stream and then exits with `code`. */
function writer(options: {
  readonly bytes: number;
  readonly stream: Stream;
  readonly code: number;
}): string[] {
  let redirect = "";
  if (options.stream === "stderr") {
    redirect = " >&2";
  }
  return ["sh", "-c", `head -c ${options.bytes} /dev/zero | tr '\\0' a${redirect}; exit ${options.code}`];
}

/** Runs the same command RACE_RUNS times together, and gives back how each run ended. */
function runRaceCase(argv: readonly string[]): Promise<ControlOutcome[]> {
  return Promise.all(
    Array.from({ length: RACE_RUNS }, () =>
      runControlCommand({ argv: [...argv], timeoutMs: RACE_COMMAND_TIMEOUT_MS }),
    ),
  );
}

/** The outcome as an `exited` one, or an error naming how it ended instead. */
function exitedOf(outcome: ControlOutcome): Extract<ControlOutcome, { readonly kind: "exited" }> {
  if (outcome.kind !== "exited") {
    throw new Error(`expected an exited outcome, got ${outcome.kind}`);
  }
  return outcome;
}

/** How a flooded run ended: one of the two verdicts the case accepts, or what it did instead. */
function floodVerdictOf(outcome: ControlOutcome, stream: Stream): string {
  switch (outcome.kind) {
    case "killed":
      return `killed by ${outcome.signal}`;
    case "incomplete":
      if (outcome.code === 0 && outcome.reason.includes(`${stream} passed the ${CAP} byte cap`)) {
        return INCOMPLETE_PAST_CAP;
      }
      return `incomplete with code ${outcome.code}: ${outcome.reason}`;
    case "exited":
    case "notStarted":
      return outcome.kind;
    default: {
      const unreachable: never = outcome;
      throw new Error(`unknown control outcome: ${JSON.stringify(unreachable)}`);
    }
  }
}

/** Whether `pid` is still the background sleep, by the command line Linux keeps for a running process. */
async function isTheSleep(pid: number): Promise<boolean> {
  try {
    return (await Bun.file(`/proc/${pid}/cmdline`).text()) === `sleep\0${BACKGROUND_HOLD_SECONDS}\0`;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      (error.code === "ENOENT" || error.code === "ESRCH" || error.code === "EACCES")
    ) {
      // A process that has ended has no command line left to read.
      return false;
    }
    throw error;
  }
}

/**
 * Ends the background sleep a case started, which would hold the pipe for the rest of its time, past the test, and
 * removes the file that names it. A sleep that has already ended is what the kill wants, so it is no failure.
 */
async function endBackground(pidFile: string): Promise<void> {
  const file = Bun.file(pidFile);
  if (!(await file.exists())) {
    return;
  }
  try {
    const pid = Number((await file.text()).trim());
    // A file the shell made but had not yet written names no process, and a kill of 0 would signal this test's own.
    // A sleep that has ended may have left its pid to another process, so only the sleep itself is ended.
    if (Number.isInteger(pid) && pid > 0 && (await isTheSleep(pid))) {
      process.kill(pid);
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
  } finally {
    await file.delete();
  }
}

/**
 * Runs `check`, then ends the background sleep it started. When `check` fails, its failure is the one reported,
 * so a cleanup that fails too never hides it: the sleep then ends by itself within its hold.
 */
async function endingBackground(pidFile: string, check: () => Promise<void>): Promise<void> {
  let hasChecked = false;
  try {
    await check();
    hasChecked = true;
  } finally {
    await endBackground(pidFile).catch((failure: unknown) => {
      if (hasChecked) {
        throw failure;
      }
    });
  }
}

describe("runControlCommand exits", () => {
  test("a command that exits reports its code and everything it wrote to both streams", async () => {
    const outcome = await runControlCommand({
      argv: ["sh", "-c", "echo out; echo err >&2; exit 3"],
      timeoutMs: 5000,
    });
    expect(outcome).toEqual({ kind: "exited", code: 3, stdout: "out\n", stderr: "err\n" });
  });

  test(
    "output exactly at the cap is captured whole",
    async () => {
      const outcomes = await runRaceCase(writer({ bytes: CAP, stream: "stdout", code: 0 }));
      for (const outcome of outcomes) {
        expect(outcome.kind).toBe("exited");
        expect(exitedOf(outcome).stdout.length).toBe(CAP);
      }
    },
    RACE_CASE_TIMEOUT_MS,
  );
});

describe("runControlCommand captured output", () => {
  for (const stream of ["stdout", "stderr"] as const) {
    test(
      `a flood on ${stream} is never reported as a successful exit with part of its output`,
      async () => {
        const outcomes = await runRaceCase(writer({ bytes: FLOOD_BYTES, stream, code: 0 }));
        for (const outcome of outcomes) {
          // Killed by the cap, or exited on its own before the kill landed: never `exited`.
          expect([KILLED_BY_CAP, INCOMPLETE_PAST_CAP]).toContain(floodVerdictOf(outcome, stream));
        }
      },
      RACE_CASE_TIMEOUT_MS,
    );
  }

  test(
    "a pipe a background process keeps open past the command's exit is incomplete, not partial output",
    async () => {
      const pidFile = `/tmp/seatd-background-${crypto.randomUUID()}`;
      await endingBackground(pidFile, async () => {
        const outcome = await runControlCommand({
          argv: ["sh", "-c", `echo A; sleep ${BACKGROUND_HOLD_SECONDS} & echo $! > ${pidFile}; exit 0`],
          timeoutMs: 10_000,
        });
        const givenUpAfterExitMs = Date.now() - Bun.file(pidFile).lastModified;
        expect(outcome).toEqual({
          kind: "incomplete",
          code: 0,
          reason: `stdout was still open ${DRAIN_DEADLINE_MS} ms after the command exited`,
        });
        // The capture is given up soon after the exit, not held until the pipe closes.
        expect(givenUpAfterExitMs).toBeLessThan(GIVEN_UP_AFTER_EXIT_WITHIN_MS);
      });
    },
    BACKGROUND_PIPE_CASE_TIMEOUT_MS,
  );
});

describe("runControlCommand timeouts and spawn failures", () => {
  test("a command that outlives its timeout is killed", async () => {
    const startedAt = Date.now();
    const outcome = await runControlCommand({ argv: ["sleep", "10"], timeoutMs: 200 });
    expect(outcome).toEqual({ kind: "killed", signal: "SIGKILL" });
    expect(Date.now() - startedAt).toBeLessThan(KILLED_COMMAND_REPORTED_WITHIN_MS);
  });

  test("a binary that cannot be spawned is not started", async () => {
    const outcome = await runControlCommand({ argv: ["/nonexistent/seatd-no-such-binary"], timeoutMs: 1000 });
    expect(outcome.kind).toBe("notStarted");
  });
});

/*
 * The adapter says three things on stderr, each for a runtime that misbehaves in a way no real command can be made to:
 * a reader that will not release, an exit that cannot be waited for, and a kill that fails. A child gives it such a
 * runtime, on a terminal that has closed.
 */
test("what cannot be said once the terminal under stderr has closed leaves no rejection unhandled", async () => {
  const report = `/tmp/seatd-control-command-${crypto.randomUUID()}.json`;
  const script = `
    const { runControlCommand } = await import(${JSON.stringify(`${import.meta.dir}/run-control-command.ts`)});
    const unhandled = [];
    process.on("unhandledRejection", (error) => unhandled.push(String(error)));
    const pipe = () => ({
      getReader: () => ({
        read: async () => ({ done: true }),
        cancel: async () => undefined,
        releaseLock: () => {
          throw new Error("the reader would not release");
        },
      }),
    });
    Bun.spawn = () => ({
      stdout: pipe(),
      stderr: pipe(),
      exited: Promise.reject(new Error("the exit could not be waited for")),
      kill: () => {
        throw new Error("the kill failed");
      },
    });
    process.on("SIGHUP", async () => {
      const outcome = await runControlCommand({ argv: ["true"], timeoutMs: 1000 });
      await Bun.sleep(100);
      await Bun.write(${JSON.stringify(report)}, JSON.stringify({ outcome, unhandled }));
      process.exit(0);
    });
    console.log("ready");
    setInterval(() => undefined, 60_000);
  `;
  const ready = Promise.withResolvers<void>();
  const child = Bun.spawn([process.execPath, "--eval", script], {
    terminal: { cols: 200, rows: 24, data: (): void => ready.resolve() },
  });
  try {
    await ready.promise;
    child.terminal?.close();
    await child.exited;
    expect(await Bun.file(report).json()).toEqual({
      outcome: { kind: "killed", signal: "SIGKILL" },
      unhandled: [],
    });
  } finally {
    child.kill("SIGKILL");
    await Bun.file(report)
      .delete()
      .catch((error: unknown): unknown => error);
  }
});
