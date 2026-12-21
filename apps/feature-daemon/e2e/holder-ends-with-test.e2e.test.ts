import { describe, expect, test } from "@seatd/host/_seated-tests";
import { stateOfProcess, stopSameProcess } from "./_real-holder.ts";

/*
 * A real holder a test starts does not outlive the run. A holder outlives the process that started it by design, so a
 * test that throws before it stops its holder would leave it running, a child of nothing, after its `bun test` exits;
 * a failing check run once left nineteen behind on one machine this way. The holder's own cleanup ends it with its
 * test; when Bun skips that cleanup, the holder's reaper ends it once the run's process has gone.
 */

const LEFT_BY_A_THROW = `${import.meta.dir}/_holder-left-by-a-throw.ts`;
const HOLDER = /^holder (?<identity>(?<pid>\d+)@\S+)$/mu;
const ONE_FAILURE = /^ 1 fail$/mu;
const HOME = /^home (?<dir>\/tmp\/\S+)$/mu;
/** The fixture's own test waits up to 8 s for its holder to listen, which Bun's 5 s default would cut short. */
const FIXTURE_TIMEOUT_MS = 15_000;
/** Each case's own time: the fixture's run, the wait for its holder to go, and the stop that follows. */
const CASE_TIMEOUT_MS = 60_000;
/**
 * How long a holder whose run has exited may take to end: longer than its reaper waits before it kills, and inside
 * the test's own time. A holder with no terminal ends on the reaper's first signal, a moment after the run exits.
 */
const SETTLE_MS = 20_000;
const POLL_MS = 50;

interface FixtureRun {
  readonly code: number;
  readonly output: string;
  readonly pid: number;
  readonly identity: string;
  /** The home the run made, which the run itself removes only when its cleanups all ran. */
  readonly home: string;
}

async function runFixture(isEarlierCleanupFailing: boolean): Promise<FixtureRun> {
  const run = Bun.spawn([process.execPath, "test", LEFT_BY_A_THROW, `--timeout=${FIXTURE_TIMEOUT_MS}`], {
    env: {
      ...Bun.env,
      ...Object.fromEntries([
        ["SEATD_FIXTURE_EARLIER_CLEANUP_FAILS", String(Number(isEarlierCleanupFailing))],
      ]),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  const output = `${stdout}\n${stderr}`;
  const shown = HOLDER.exec(output)?.groups;
  const home = HOME.exec(output)?.groups?.dir;
  if (shown?.identity === undefined || shown.pid === undefined || home === undefined) {
    throw new Error(`the run named no holder it started, or no home (exit ${code}):\n${output}`);
  }
  return { code, output, pid: Number(shown.pid), identity: shown.identity, home };
}

/** Ends the run's holder if anything left it, and removes the run's home. */
async function cleared(run: FixtureRun): Promise<void> {
  await stopSameProcess(run.pid, run.identity);
  await Bun.spawn(["rm", "-rf", run.home]).exited;
}

function holderState(run: FixtureRun): "running" | "gone" | "unknown" {
  return stateOfProcess(run.pid, run.identity);
}

/** Waits, up to a bound, for the run's holder to stop running, and says nothing of whether it did. */
async function settled(run: FixtureRun): Promise<void> {
  const deadline = Date.now() + SETTLE_MS;
  while (holderState(run) === "running" && Date.now() < deadline) {
    await Bun.sleep(POLL_MS);
  }
}

describe("a real holder a test starts does not outlive the run", () => {
  test(
    "a test that throws before stopping its holder has it stopped by the holder's own cleanup",
    async () => {
      const run = await runFixture(false);
      try {
        expect({
          code: run.code,
          failedAsIntended: run.output.includes("setup failed after the holder started"),
          failedOnce: ONE_FAILURE.test(run.output),
          stoppedByItsOwnCleanup: run.output.includes("after its own cleanup the holder is running: false"),
          holder: holderState(run),
        }).toEqual({
          code: 1,
          failedAsIntended: true,
          failedOnce: true,
          stoppedByItsOwnCleanup: true,
          holder: "gone",
        });
      } finally {
        await cleared(run);
      }
    },
    CASE_TIMEOUT_MS,
  );

  test(
    "when an earlier cleanup fails and the holder's own never runs, the holder still ends with the run",
    async () => {
      const run = await runFixture(true);
      try {
        // The holder's reaper ends it once the run's process has gone, a moment after the run exits.
        await settled(run);
        expect({
          code: run.code,
          earlierCleanupFailed: run.output.includes("an earlier cleanup failed"),
          // Were the holder's own cleanup to run after all, it would end the holder and this case would say nothing of
          // the reaper: the cleanup registered after it prints this line, and Bun skips both.
          laterCleanupsRan: run.output.includes("after its own cleanup the holder is running"),
          holder: holderState(run),
        }).toEqual({ code: 1, earlierCleanupFailed: true, laterCleanupsRan: false, holder: "gone" });
      } finally {
        await cleared(run);
      }
    },
    CASE_TIMEOUT_MS,
  );
});
