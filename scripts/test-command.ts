// The whole test suite as one command, shared by the check's "bun test" step and `bun run test` (test-full.ts): the
// same workers, the same timeout, and the same reading of the JUnit report, which names every failed and every skipped
// test.
// Files run on worker processes that each keep one module registry (`--no-isolate`), the slowest first by the
// durations in scripts/test-timings.json. How many workers is the machine's answer, not a constant: see workerCount.

import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
import { workerCountOf } from "./host-sizing.ts";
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

/** What this machine answers. Bun reads a CPU quota, so a capped run is sized to its cap without being told. */
function workerCount(): number {
  return workerCountOf({
    asked: Bun.env[SEATD_VARIABLE.testWorkers.current],
    cpus: navigator.hardwareConcurrency,
  });
}
/**
 * How many concurrent test cases each worker runs: bunfig.toml runs every integration file's cases concurrently, and
 * Bun's default of 20 a worker would put hundreds on the machine at once. Their processes, descriptors and load
 * crowd the tests that watch the host within a 50 ms window (process-roots, message-channels-direct-root). Four a
 * worker leaves those windows alone, without a filter or a longer timeout, and the host's own CPUs bound the total,
 * since workerCount already leaves some of them free.
 */
const CASES_PER_WORKER = 4;
const TIMINGS_FILE = "scripts/test-timings.json";

/** The command that runs every test and writes its JUnit report to `report`, from the root of the tree. */
export const testCommand = (report: string): readonly string[] => [
  "bun",
  "test",
  `--parallel=${workerCount()}`,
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
export async function testReportVerdict(
  report: string,
  selected: readonly string[] = [],
): Promise<string | undefined> {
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
  const cases = reportedTests(text);
  const count = cases.length;
  if (selected.length > 0) {
    const files = new Set(cases.map((entry) => entry.file));
    for (const path of selected) {
      if (!files.has(path)) {
        reasons.push(`bun test reported no cases for ${path}`);
      }
    }
  }
  console.log(`tests reported: ${count}, skipped or todo: ${skipped.length}, failed: ${failures.length}`);
  if (count === 0) {
    reasons.push("bun test reported no cases");
  }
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
