import { expect, setDefaultTimeout, test } from "bun:test";
import { RUNNING_BUN_ENV, runToEnd, withTree } from "./_temp-tree.ts";
import { sampleEnvironment } from "./model-sample.ts";
import { testCommand, testReportVerdict } from "./test-command.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/** What the checks make of the report their own test command wrote, run for real over a tree under /tmp. */

setDefaultTimeout(TEST_TIMEOUT_MS);

/** Runs the test command over one file of `lines`, with the sample's environment, and gives the report's verdict. */
async function verdictOn(...lines: readonly string[]): Promise<string | undefined> {
  const files = {
    "scripts/test-timings.json": '{"version":1,"files":{}}',
    "apps/example.service.test.ts": ['import { expect, test } from "bun:test";', ...lines, ""].join("\n"),
  };
  // What a caller replaying one shrunk failure has set.
  const replaying = Object.fromEntries([
    ["ACP_MODEL_PATH", "0:0"],
    ["ACP_MODEL_RUNS", "999999"],
  ]);
  return await withTree(files, async (cwd) => {
    const report = `${cwd}/report.xml`;
    await runToEnd(testCommand(report), {
      cwd,
      env: sampleEnvironment({ ...RUNNING_BUN_ENV, ...replaying }),
    });
    return await testReportVerdict(report);
  });
}

test("a green run passes, on a fresh sample rather than its caller's replay", async () => {
  const verdict = await verdictOn(
    'test("a fresh sample", () => {',
    "  expect(Bun.env.ACP_MODEL_PATH).toBeUndefined();",
    '  expect(Bun.env.ACP_MODEL_RUNS).toBe("50");',
    "  expect(Bun.env.ACP_QUIET_SEED).toBe(Bun.env.ACP_MODEL_SEED);",
    "  expect(Bun.env.ACP_QUIET_SEED).toBeDefined();",
    "});",
  );
  expect(verdict).toBeUndefined();
});

test("a failed test and a skipped one each fail the run, which names the exact case", async () => {
  expect(await verdictOn('test("late reply settles twice", () => expect(2).toBe(1));')).toContain(
    "late reply settles twice",
  );
  expect(await verdictOn('test("works", () => {});', 'test.skip("replay after close", () => {});')).toContain(
    "replay after close",
  );
});

test("a run that reports no test fails", async () => {
  expect(await verdictOn()).toBeString();
});
