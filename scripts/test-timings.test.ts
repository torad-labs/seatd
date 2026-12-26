import { expect, test } from "bun:test";
import { describeHints, timingsFrom, timingsLines } from "./test-timings.ts";

const SLOW_ON_LINUX = 12.3456;
const SLOW_ON_MAC = 20.5;
const JOURNEY = 3;
const TOO_QUICK_TO_MEASURE = 0;
const MANY_FILES = 120;

/** A line as `gh run view --log` gives it: the job, the step and the time, then what the step printed. */
const logged = (job: string, line: string): string =>
  `${job}\tUNKNOWN STEP\t2026-12-17T19:58:30.2418700Z ${line}`;

test("a shard's lines hold every file in milliseconds, one too quick to measure as 1 ms", () => {
  const lines = timingsLines([
    { file: "apps/slow.integration.test.ts", seconds: SLOW_ON_LINUX },
    { file: "apps/quick.test.ts", seconds: TOO_QUICK_TO_MEASURE },
  ]);
  expect(lines).toEqual(['file-times-ms: {"apps/slow.integration.test.ts":12346,"apps/quick.test.ts":1}']);
});

test("a shard of many files is printed on several lines, and reading them back loses no file", () => {
  const times = Array.from({ length: MANY_FILES }, (_, index) => ({
    file: `apps/f${index}.test.ts`,
    seconds: index,
  }));
  const lines = timingsLines(times);
  expect(lines.length).toBeGreaterThan(1);
  const read = timingsFrom(lines.map((line) => logged("Tests 1/3 (ubuntu-latest)", line)).join("\n"));
  expect(read.lines).toBe(lines.length);
  expect(Object.keys(read.timings.files)).toEqual(times.map(({ file }) => file).toReversed());
});

test("a log retains only file timings, sorted by duration and name with no synthetic entries", () => {
  const log = [
    logged("Tests 2/3 (macos-latest)", "Tests 2/3: 481 files, 4650 tests, 0 skipped or todo, 406s"),
    ...timingsLines([
      { file: "apps/web/journey.e2e.test.ts", seconds: JOURNEY },
      { file: "apps/a-tie.test.ts", seconds: JOURNEY },
      { file: "apps/slow.integration.test.ts", seconds: SLOW_ON_LINUX },
    ]).map((line) => logged("Tests 1/3 (ubuntu-latest)", line)),
    ...timingsLines([{ file: "apps/slow.integration.test.ts", seconds: SLOW_ON_MAC }]).map((line) =>
      logged("Tests 1/3 (macos-latest)", line),
    ),
  ].join("\n");
  expect(JSON.stringify(timingsFrom(log).timings)).toBe(
    '{"version":1,"files":{"apps/slow.integration.test.ts":20500,"apps/a-tie.test.ts":3000,"apps/web/journey.e2e.test.ts":3000}}',
  );
  expect(timingsFrom(logged("Static (ubuntu-latest)", "check passed")).lines).toBe(0);
});

test("a shard reports unhinted work separately and ignores hints for files on other shards", () => {
  const times = [
    { file: "known.test.ts", seconds: SLOW_ON_MAC },
    { file: "new.test.ts", seconds: JOURNEY },
  ];
  const hints = timingsFrom(
    timingsLines([
      { file: "known.test.ts", seconds: SLOW_ON_LINUX },
      { file: "elsewhere.test.ts", seconds: JOURNEY },
    ]).join("\n"),
  ).timings;
  expect(describeHints(times, hints)).toBe(
    "file-seconds: 23.5 measured, 12.3 hinted, 3.0 measured without hints",
  );
});
