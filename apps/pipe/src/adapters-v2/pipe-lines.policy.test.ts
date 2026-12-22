import { expect, test } from "bun:test";
import { Lines } from "./pipe-lines.policy.ts";

const LIMIT = 10;

test("lines come whole however they are cut, and the last needs no ending", () => {
  const lines = new Lines();
  expect(lines.push("a\r\nb")).toEqual(["a"]);
  expect(lines.push("c")).toEqual([]);
  expect(lines.push("\n\nd")).toEqual(["bc", ""]);
  expect(lines.push("", true)).toEqual(["d"]);
});

test("a line past the limit is passed over, and the ones after it are read", () => {
  const lines = new Lines(LIMIT);
  expect(lines.push(`fits\n${"1".repeat(LIMIT / 2 + 1)}`)).toEqual(["fits"]);
  expect(lines.push("2".repeat(LIMIT))).toEqual([]);
  expect(lines.push("3\nnext\n")).toEqual(["next"]);
  expect(lines.skipped).toBe(1);
});
