import { expect, test } from "bun:test";
import { Lines } from "./pipe-lines.policy.ts";

const LIMIT = 10;

test("split records stay whole across an oversized line, including the last unterminated record", () => {
  const lines = new Lines(LIMIT);
  expect(lines.push(`fits\n${"1".repeat(LIMIT / 2 + 1)}`)).toEqual(["fits"]);
  expect(lines.push("2".repeat(LIMIT))).toEqual([]);
  expect(lines.push("3\nnext\n")).toEqual(["next"]);
  expect(lines.skipped).toBe(1);
  expect(lines.push("a\r\nb")).toEqual(["a"]);
  expect(lines.push("c")).toEqual([]);
  expect(lines.push("\n\nd")).toEqual(["bc", ""]);
  expect(lines.push("", true)).toEqual(["d"]);
  expect(lines.skipped).toBe(1);
});
