import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { runToEnd, withTree } from "./_temp-tree.ts";
import {
  describeFailed,
  describeSkipped,
  failedTests,
  reportedTests,
  skippedTests,
} from "./skipped-tests.ts";
import { testCommand } from "./test-command.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/**
 * The check fails a green `bun test` that left tests out. These tests run the check's own test command, the parallel
 * one, for real over a tree written under /tmp, read the JUnit report it wrote, and judge what the check would see in it.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const SEATS_GROUP = 'seats & <their> "names"';
const NEEDS_A_READER = "needs a reader";
const RUNS_WHEN_FALSE = "runs when the condition is false";
const SCOPE_GROUP = "a real scope (needs systemd-run)";
const SKIPPED_TEST_COUNT = 3;

/** The tests in the seats file, one line each, numbered by the comments. */
const SEAT_TEST = [
  'import { describe, expect, test } from "bun:test";', // 1
  `describe(${JSON.stringify(SEATS_GROUP)}, () => {`, // 2
  '  test("runs", () => expect(1).toBe(1));', // 3
  '  test.skip("skipped", () => {});', // 4
  '  describe("as root", () => {', // 5
  `    test.skipIf(true)(${JSON.stringify(NEEDS_A_READER)}, () => {});`, // 6
  "  });", // 7
  `  test.skipIf(false)(${JSON.stringify(RUNS_WHEN_FALSE)}, () => expect(1).toBe(1));`, // 8
  '  test.todo("later");', // 9
  "});",
  "",
].join("\n");

const SCOPE_TEST = [
  'import { describe, expect, test } from "bun:test";', // 1
  'describe("scopes", () => {', // 2
  '  test("runs on every host", () => expect(1).toBe(1));', // 3
  `  describe.skipIf(true)(${JSON.stringify(SCOPE_GROUP)}, () => {`, // 4
  '    test("holds the seat", () => {});', // 5
  '    test("stops it", () => {});', // 6
  "  });", // 7
  "});", // 8
  "",
].join("\n");

const ALL_RAN_TEST = [
  'import { expect, test } from "bun:test";',
  'test("runs", () => expect(1).toBe(1));',
  'test.if(true)("runs on its condition", () => expect(2).toBe(2));',
  "",
].join("\n");

/** Lines of the long error's screen: more than the check shows. */
const SCREEN_LINES = 100;
/** An error of many lines, as a page's whole text in a browser test's failure. */
const LONG_ERROR = `Terminal did not display <READY> & more:\n${"screen line\n".repeat(SCREEN_LINES)}`;
/** Two failing tests: an expectation that does not hold, and an error of many lines thrown in a group. */
const FAILING_TEST = [
  'import { describe, expect, test } from "bun:test";', // 1
  'test("passes", () => expect(1).toBe(1));', // 2
  'test("expects a marker", () => expect("abc").toContain("SGR_LARGE_OK"));', // 3
  `describe(${JSON.stringify(SEATS_GROUP)}, () => {`, // 4
  '  test("throws", () => {', // 5
  `    throw new Error(${JSON.stringify(LONG_ERROR)});`, // 6
  "  });", // 7
  "});", // 8
  "",
].join("\n");
/** Lines of a failure's error the check shows before it cuts the rest. */
const SHOWN_ERROR_LINES = 40;

interface BunTestRun {
  readonly report: string;
  readonly exit: number;
}

interface Place {
  readonly file: string;
  readonly line: number;
  readonly reason: "skipped" | "todo";
}

/**
 * Runs the check's test command over `files` in a tree of their own and returns the JUnit report and the exit code.
 * The tree holds no scripts/test-timings.json, so the run also shows the command does without the durations file.
 */
function bunTestReport(files: Readonly<Record<string, string>>): Promise<BunTestRun> {
  return withTree(files, async (tree) => {
    const report = `${tree}/report.xml`;
    const run = await runToEnd(testCommand(report), { cwd: tree });
    return { report: await Bun.file(report).text(), exit: run.exit };
  });
}

const alphabetical = (a: string, b: string): number => a.localeCompare(b);

/** Where each skipped test of the report is, and why it was left out. */
const placesOf = (report: string): Place[] =>
  skippedTests(report).map((left) => ({ file: left.file, line: left.line, reason: left.reason }));

describe("tests a green bun test left out", () => {
  test("a skipped, a conditionally skipped and a todo test are each named with their place", async () => {
    const { report, exit } = await bunTestReport({ "seat.test.ts": SEAT_TEST });

    expect(exit).toBe(0);
    const skipped = skippedTests(report);
    expect(placesOf(report)).toEqual([
      { file: "seat.test.ts", line: 4, reason: "skipped" },
      { file: "seat.test.ts", line: 6, reason: "skipped" },
      { file: "seat.test.ts", line: 9, reason: "todo" },
    ]);
    expect(skipped[0]?.name).toContain(SEATS_GROUP);
    expect(skipped[1]?.name).toEndWith(NEEDS_A_READER);
    expect(describeSkipped(skipped).split("\n")).toHaveLength(SKIPPED_TEST_COUNT);
    expect(describeSkipped(skipped)).toContain("seat.test.ts:6");
  });

  test("a group left out by its condition names each test in it, and its name carries the reason", async () => {
    const { report, exit } = await bunTestReport({ "scope.test.ts": SCOPE_TEST });

    expect(exit).toBe(0);
    expect(placesOf(report)).toEqual([
      { file: "scope.test.ts", line: 5, reason: "skipped" },
      { file: "scope.test.ts", line: 6, reason: "skipped" },
    ]);
    expect(skippedTests(report).every((left) => left.name.includes(SCOPE_GROUP))).toBe(true);
  });

  test("a run where every test ran leaves nothing out", async () => {
    const { report, exit } = await bunTestReport({ "seat.test.ts": ALL_RAN_TEST });

    expect(exit).toBe(0);
    expect(skippedTests(report)).toEqual([]);
  });
});

describe("tests a red bun test failed", () => {
  test("each failed test is named with its place and the error it failed on, a long error cut", async () => {
    const { report, exit } = await bunTestReport({ "seat.test.ts": FAILING_TEST });

    expect(exit).not.toBe(0);
    const failed = failedTests(report);
    expect(failed.map((failure) => ({ file: failure.file, line: failure.line }))).toEqual([
      { file: "seat.test.ts", line: 3 },
      { file: "seat.test.ts", line: 5 },
    ]);
    expect(failed[0]?.error).toContain('Expected to contain: "SGR_LARGE_OK"');
    expect(failed[1]?.name).toBe(`${SEATS_GROUP} > throws`);
    expect(failed[1]?.error).toContain("Terminal did not display <READY> & more:");
    const printed = describeFailed(failed);
    expect(printed).toContain("fail  seat.test.ts:3  expects a marker");
    expect(printed).toContain("more line(s)");
    expect(printed.split("\n").filter((line) => line.includes("screen line"))).toHaveLength(
      SHOWN_ERROR_LINES - 1,
    );
  });

  test("a run where every test passed has no failure", async () => {
    const { report, exit } = await bunTestReport({ "seat.test.ts": ALL_RAN_TEST });

    expect(exit).toBe(0);
    expect(failedTests(report)).toEqual([]);
  });
});

describe("tests spread over several files by the parallel workers", () => {
  test("every file's failed and left-out tests are named with their own file, and the run is red", async () => {
    const { report, exit } = await bunTestReport({
      "ran.test.ts": ALL_RAN_TEST,
      "seat.test.ts": SEAT_TEST,
      "scope.test.ts": SCOPE_TEST,
      "failing.test.ts": FAILING_TEST,
    });

    expect(exit).not.toBe(0);
    expect(
      failedTests(report)
        .map((failure) => `${failure.file}:${failure.line}`)
        .toSorted(alphabetical),
    ).toEqual(["failing.test.ts:3", "failing.test.ts:5"]);
    expect(
      placesOf(report).toSorted((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`)),
    ).toEqual([
      { file: "scope.test.ts", line: 5, reason: "skipped" },
      { file: "scope.test.ts", line: 6, reason: "skipped" },
      { file: "seat.test.ts", line: 4, reason: "skipped" },
      { file: "seat.test.ts", line: 6, reason: "skipped" },
      { file: "seat.test.ts", line: 9, reason: "todo" },
    ]);
    // Every file's tests reach the report: none lost by a worker, and the ones that ran are listed beside the rest.
    expect(
      [...new Set(reportedTests(report).map((reported) => reported.file))].toSorted(alphabetical),
    ).toEqual(["failing.test.ts", "ran.test.ts", "scope.test.ts", "seat.test.ts"]);
    expect(reportedTests(report).filter((reported) => reported.file === "ran.test.ts")).toHaveLength(2);
  });

  test("files that all pass leave nothing failed or left out and the run is green", async () => {
    const { report, exit } = await bunTestReport({
      "one.test.ts": ALL_RAN_TEST,
      "two.test.ts": ALL_RAN_TEST,
      "three.test.ts": ALL_RAN_TEST,
    });

    expect(exit).toBe(0);
    expect(failedTests(report)).toEqual([]);
    expect(skippedTests(report)).toEqual([]);
    // Each file reports both of its tests once: a file the workers lost or ran twice changes this list.
    expect(
      reportedTests(report)
        .map((reported) => `${reported.file} ${reported.name}`)
        .toSorted(alphabetical),
    ).toEqual(
      ["one", "two", "three"]
        .flatMap((file) => [`${file}.test.ts runs`, `${file}.test.ts runs on its condition`])
        .toSorted(alphabetical),
    );
  });
});
