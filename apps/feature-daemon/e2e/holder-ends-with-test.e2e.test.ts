import { describe, expect, test } from "@seatd/host/_seated-tests";
import { stateOfProcess, stopHolderProcess } from "./_real-holder.ts";

/*
 * A real holder a test starts ends with that test. A holder outlives the process that started it by design, so a test
 * that throws before it stops its holder would leave it running, a child of nothing, after its `bun test` exits; a
 * failing check run once left nineteen behind on one machine this way.
 */

const LEFT_BY_A_THROW = `${import.meta.dir}/_holder-left-by-a-throw.ts`;
const HOLDER = /^holder (?<identity>(?<pid>\d+)@\S+)$/mu;
const ONE_FAILURE = /^ 1 fail$/mu;
/** How long a holder whose run has exited may take to end, well inside the test's own time. */
const SETTLE_MS = 3000;
const POLL_MS = 50;

interface FixtureRun {
  readonly code: number;
  readonly output: string;
  readonly pid: number;
  readonly identity: string;
}

async function runFixture(isEarlierCleanupFailing: boolean): Promise<FixtureRun> {
  const run = Bun.spawn([process.execPath, "test", LEFT_BY_A_THROW], {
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
  if (shown?.identity === undefined || shown.pid === undefined) {
    throw new Error(`the run named no holder it started (exit ${code}):\n${output}`);
  }
  return { code, output, pid: Number(shown.pid), identity: shown.identity };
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

/** Ends the run's holder only while it is still that same process, never a later one given its pid. */
async function stopIfStillRunning(run: FixtureRun): Promise<void> {
  if (holderState(run) === "running") {
    await stopHolderProcess(run.pid);
  }
}

describe("a real holder ends with the test that started it", () => {
  test("a test that throws before stopping its holder has it stopped by the holder's own cleanup", async () => {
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
      await stopIfStillRunning(run);
    }
  });

  test("when an earlier cleanup fails and the holder's own never runs, the holder still ends with the run", async () => {
    const run = await runFixture(true);
    try {
      // The holder's reaper ends it once the run's process has gone, a moment after the run exits.
      await settled(run);
      expect({
        code: run.code,
        earlierCleanupFailed: run.output.includes("an earlier cleanup failed"),
        holder: holderState(run),
      }).toEqual({ code: 1, earlierCleanupFailed: true, holder: "gone" });
    } finally {
      await stopIfStillRunning(run);
    }
  });
});
