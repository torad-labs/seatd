import { expect, test } from "bun:test";
import { describeSlowest, fileTimes } from "./test-file-times.ts";

/** A report as bun test writes it: two files, one with a describe inside it that took longer than the file did. */
const REPORT = [
  '<testsuites name="bun test" tests="3" time="12.5">',
  '  <testsuite name="scripts/quick.test.ts" file="scripts/quick.test.ts" tests="1" time="0.25">',
  '    <testcase name="runs" classname="" time="0.2" file="scripts/quick.test.ts" />',
  "  </testsuite>",
  '  <testsuite name="apps/e2e/slow.e2e.test.ts" file="apps/e2e/slow.e2e.test.ts" tests="2" time="11.75">',
  '    <testsuite name="a group" file="apps/e2e/slow.e2e.test.ts" line="4" tests="2" time="40.5">',
  '      <testcase name="waits" classname="a group" time="11.5" file="apps/e2e/slow.e2e.test.ts" />',
  "    </testsuite>",
  "  </testsuite>",
  "</testsuites>",
].join("\n");
const MORE_THAN_THERE_ARE = 5;

test("each file is timed by the suite named for it, never by a describe inside it, the slowest first", () => {
  expect(fileTimes(REPORT)).toEqual([
    { file: "apps/e2e/slow.e2e.test.ts", seconds: 11.75 },
    { file: "scripts/quick.test.ts", seconds: 0.25 },
  ]);
});

test("the slowest are named on one line, as many as asked for", () => {
  expect(describeSlowest(fileTimes(REPORT), 1)).toBe("11.8s apps/e2e/slow.e2e.test.ts");
  expect(describeSlowest(fileTimes(REPORT), MORE_THAN_THERE_ARE)).toBe(
    "11.8s apps/e2e/slow.e2e.test.ts, 0.3s scripts/quick.test.ts",
  );
});
