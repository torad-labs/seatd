import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { ranOver } from "./_acp-ran-over.ts";
import {
  CHECKS,
  FINDS_FOLDERS,
  leavesWait,
  makesFolders,
  nextFile,
  STATE,
  timesOut,
} from "./_acp-wait-owned-fixtures.ts";

afterAll(endOwned);

/*
 * What a wait, a process or a folder a test left behind comes to, whatever the test file says. Bun ends a test that
 * outlasts its timeout by moving on, never runs its `finally`, offers a helper no hook it can register from inside a
 * concurrent test, and ends its process without an exit event. So what is registered is owned by the test file that was
 * running, and ended once another file runs.
 *
 * A test that times out fails its run, so each case runs a `bun test` of its own over files written into a folder of
 * their own, as the check runs the suite (a concurrent glob, the files of a worker in one process). None of the files
 * mentions how anything ends.
 */

const HERE: string = import.meta.dir;
const SHORT_FILE_MS = 5;
const LONG_FILE_MS = 600;
const FIRST = "a wait in a test the runner gives up on, with a process the scene started";
const LAST = "in the next file, the waits stopped, the process is gone and no note comes";

test("a wait a test left when the runner gave up stops, and its process ends, once another file runs", async () => {
  const { folder, report } = await ranOver(
    { "state.ts": STATE, "a-times-out.test.ts": timesOut(HERE), "b-checks.test.ts": CHECKS },
    ["--parallel=1", "--no-isolate"],
  );
  await Bun.$`rm -rf ${folder}`.quiet();
  expect(report).toContain(`(fail) ${FIRST}`);
  expect(report).toContain(`(pass) ${LAST}`);
  expect(report).not.toContain("dangling process");
});

test.each([SHORT_FILE_MS, LONG_FILE_MS])(
  "a passing test that leaves a wait nobody awaits does not fail the run, whether the next file runs %i ms or not",
  async (forMs) => {
    const { folder, report, code } = await ranOver(
      { "a-leaves-a-wait.test.ts": leavesWait(HERE), "b-next.test.ts": nextFile(forMs) },
      ["--parallel=1", "--no-isolate"],
    );
    await Bun.$`rm -rf ${folder}`.quiet();
    expect(report).toContain("0 fail");
    expect(report).not.toContain("error");
    expect(code).toBe(0);
  },
);

test("a folder made to be shared outlives the file that made it, and a folder made for the file does not", async () => {
  const { folder, report } = await ranOver(
    { "a-makes.test.ts": makesFolders(HERE), "b-finds.test.ts": FINDS_FOLDERS },
    ["--parallel=1", "--no-isolate"],
  );
  try {
    expect(report).toContain("(pass) in the next file, the folder of the first file is gone");
  } finally {
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});
