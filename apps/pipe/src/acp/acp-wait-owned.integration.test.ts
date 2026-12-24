import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import { ranOver } from "./_acp-ran-over.ts";
import { CHECKS, STATE, timesOut } from "./_acp-wait-owned-fixtures.ts";

afterAll(endOwned);

/*
 * What a wait, a process or a folder a test left behind comes to, whatever the test file says. Bun ends a test that
 * outlasts its timeout by moving on, never runs its `finally`, offers a helper no hook it can register from inside a
 * concurrent test, and ends its process without an exit event. So what is registered is owned by the test file that was
 * running, and ended once another file runs.
 *
 * A test that times out fails its run, so the case runs a `bun test` of its own over files written into a folder of
 * their own, as the check runs the suite (a concurrent glob, the files of a worker in one process). Neither of the
 * files mentions how anything ends.
 */

const HERE: string = import.meta.dir;
const FIRST = "a wait in a test the runner gives up on, with a process and folders the scene made";
const LAST =
  "in the next file, the waits stopped, the process and the file's folder are gone and no note comes";

test("what a test left when the runner gave up ends once another file runs: its wait, its process and its folder, not a shared one", async () => {
  const { folder, report } = await ranOver(
    { "state.ts": STATE, "a-times-out.test.ts": timesOut(HERE), "b-checks.test.ts": CHECKS },
    ["--parallel=1", "--no-isolate"],
  );
  await Bun.$`rm -rf ${folder}`.quiet();
  expect(report).toContain(`(fail) ${FIRST}`);
  expect(report).toContain(`(pass) ${LAST}`);
  expect(report).not.toContain("dangling process");
});
