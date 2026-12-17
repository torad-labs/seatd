// The whole test suite as one command, shared by the check's "bun test" step and `bun run test` (test-full.ts): the
// same workers, the same timeout, and the same reading of the JUnit report, which names every failed and every skipped
// test.
// Files run on four worker processes that each keep one module registry (`--no-isolate`), the slowest first by the
// durations in scripts/test-timings.json.

import { RUNNING_BUN } from "./bun-pin.ts";
import {
  describeFailed,
  describeSkipped,
  failedTests,
  reportedTests,
  skippedTests,
} from "./skipped-tests.ts";
import { describeSlowest, fileTimes } from "./test-file-times.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/** How many of the slowest test files a run names, with what each took. */
const SLOWEST_FILES = 12;
const WORKERS = 4;
/**
 * How many concurrent test cases each worker runs: bunfig.toml runs every integration file's cases concurrently, and
 * Bun's default of 20 a worker would put up to 80 on the machine at once. Their processes, descriptors and load
 * crowd the tests that watch the host within a 50 ms window (process-roots, message-channels-direct-root). Four a
 * worker holds the total to 16 and leaves those windows alone, without a filter or a longer timeout.
 */
const CASES_PER_WORKER = 4;
const TIMINGS_FILE = "scripts/test-timings.json";

/** The command that runs every test and writes its JUnit report to `report`, from the root of the tree. */
export const testCommand = (report: string): readonly string[] => [
  RUNNING_BUN,
  "test",
  `--parallel=${WORKERS}`,
  "--no-isolate",
  `--max-concurrency=${CASES_PER_WORKER}`,
  `--timings=${TIMINGS_FILE}`,
  `--timeout=${TEST_TIMEOUT_MS}`,
  "--reporter=junit",
  `--reporter-outfile=${report}`,
];

/**
 * What the report says went wrong although the command may have exited 0, or undefined when nothing did. bun test
 * exits 0 when a test is skipped or marked todo, and a test that did not run checks nothing. The report names each
 * one, so a run fails on them as it fails on a failing test. Each failed test's error is printed from it too, after
 * bun test's own output, where a reader of the output's tail finds it. The report is deleted once read.
 */
export async function testReportVerdict(report: string): Promise<string | undefined> {
  const file = Bun.file(report);
  if (!(await file.exists())) {
    return "bun test wrote no report, so the tests it left out are unknown";
  }
  const text = await file.text();
  await file.delete();
  console.log(`slowest test files: ${describeSlowest(fileTimes(text), SLOWEST_FILES)}`);
  const reasons: string[] = [];
  const failures = failedTests(text);
  const skipped = skippedTests(text);
  console.log(
    `tests reported: ${reportedTests(text).length}, skipped or todo: ${skipped.length}, failed: ${failures.length}`,
  );
  if (failures.length > 0) {
    reasons.push(`bun test failed ${failures.length} test(s):\n\n${describeFailed(failures)}`);
  }
  if (skipped.length > 0) {
    reasons.push(
      `bun test left ${skipped.length} test(s) out, and a test that does not run checks nothing:\n${describeSkipped(skipped)}`,
    );
  }
  if (reasons.length === 0) {
    return;
  }
  return reasons.join("\n\n");
}
