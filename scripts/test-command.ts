// The whole test suite as one command, shared by the check's "bun test" step and `bun run test` (test-full.ts): the
// same workers, the same timeout, and the same reading of the JUnit report, which names every failed and every skipped
// test.
// Files run on worker processes that each keep one module registry (`--no-isolate`), the slowest first by the
// durations in scripts/test-timings.json. How many workers is the machine's answer, not a constant: see workerCount.

import { freemem } from "node:os";

import { SEATD_VARIABLE } from "../packages/protocol/src/seatd-variables.ts";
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
/**
 * The workers to run on a small machine, or one whose free memory allows no more. This was the figure for every
 * machine, written for a check host with 4 GiB.
 */
const LEAST_WORKERS = 4;
/**
 * The most to run at once. Measured on a 16-core host: the suite takes 388-412 s on 4 workers, 194-211 s on 8,
 * 141-153 s on 12 and 131 s on 16. Past 8 it reddens: the browser journeys lose their race for the machine, and
 * seat-inspector-journey failed waiting 30 s for an element at both 12 and 16. Eight held over six runs, with one
 * failure in a pipe test that also cannot be pinned to the worker count. So the suite stops where it is still twice
 * as fast and no less sound, and the rest waits on the journeys standing up under load.
 */
const MOST_WORKERS = 8;
/**
 * What one worker and the children of its tests hold at peak, in MiB, with room to spare. The whole suite was
 * measured at about 1 GiB resident across every worker, so on any machine with a few gigabytes free the CPUs decide.
 */
const WORKER_MEMORY_MIB = 1536;
const BYTES_PER_MIB = 1_048_576;
/** The CPUs left for everything else on the machine: other agents, the editor, the daemon under test. */
const SPARE_CPUS = 4;

/**
 * How many workers the suite runs on: the asked-for count when one is set, else what this machine holds — its CPUs
 * less a few, bounded by its free memory and by the point where another worker buys nothing.
 *
 * The machine's load is deliberately not read. A first version fell back to `LEAST_WORKERS` on a host whose load
 * reached three quarters of its CPUs, and on the shared build boxes, which sit near that all day, it turned "the
 * machine is busy" into "your check takes twice as long" and gave back the whole gain. The workers mostly wait on
 * child processes rather than saturating a core, `SPARE_CPUS` already leaves room, and a run that must stand aside
 * says so with the variable.
 */
function workerCount(): number {
  const asked = Number(Bun.env[SEATD_VARIABLE.testWorkers.current]);
  if (Number.isInteger(asked) && asked > 0) {
    return asked;
  }
  const cpus = navigator.hardwareConcurrency;
  const byMemory = Math.floor(freemem() / BYTES_PER_MIB / WORKER_MEMORY_MIB);
  const byCpus = cpus - SPARE_CPUS;
  return Math.max(LEAST_WORKERS, Math.min(MOST_WORKERS, byCpus, byMemory));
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
