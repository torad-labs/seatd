import { expect, test } from "bun:test";
import { timingsFrom, timingsLine } from "./test-timings.ts";

const SLOW_ON_LINUX = 12.3456;
const SLOW_ON_MAC = 20.5;
const JOURNEY = 3;
const UNDER_A_SECOND = 0.9994;
const SHARD_LINES = 3;

/** A line as `gh run view --log` gives it: the job, the step and the time, then what the step printed. */
const logged = (job: string, line: string): string =>
  `${job}\tUNKNOWN STEP\t2026-12-17T19:58:30.2418700Z ${line}`;

test("a shard's line holds each file that took a second or more, in milliseconds", () => {
  const line = timingsLine([
    { file: "apps/slow.integration.test.ts", seconds: SLOW_ON_LINUX },
    { file: "apps/quick.test.ts", seconds: UNDER_A_SECOND },
  ]);
  expect(line).toBe('file-times-ms: {"apps/slow.integration.test.ts":12346}');
});

test("a run's log makes the timings: every shard's files, each at its longest on any platform, the slowest first", () => {
  const log = [
    logged(
      "Tests 1/3 (ubuntu-latest)",
      timingsLine([{ file: "apps/slow.integration.test.ts", seconds: SLOW_ON_LINUX }]),
    ),
    logged("Tests 1/3 (ubuntu-latest)", "Tests 1/3: 494 files, 3705 tests, 0 skipped or todo, 193s"),
    logged(
      "Tests 1/3 (macos-latest)",
      timingsLine([{ file: "apps/slow.integration.test.ts", seconds: SLOW_ON_MAC }]),
    ),
    logged(
      "Tests 2/3 (macos-latest)",
      timingsLine([{ file: "apps/web/journey.e2e.test.ts", seconds: JOURNEY }]),
    ),
  ].join("\n");
  const { shards, timings } = timingsFrom(log);
  expect(shards).toBe(SHARD_LINES);
  expect(JSON.stringify(timings)).toBe(
    '{"version":1,"files":{"apps/slow.integration.test.ts":20500,"apps/web/journey.e2e.test.ts":3000}}',
  );
});

test("a log with no shard's line reports none, so nothing is written from it", () => {
  expect(timingsFrom(logged("Static (ubuntu-latest)", "check passed"))).toEqual({
    shards: 0,
    timings: { version: 1, files: {} },
  });
});
