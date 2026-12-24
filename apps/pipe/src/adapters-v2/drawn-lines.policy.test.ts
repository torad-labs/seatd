import { expect, test } from "bun:test";
import { DrawnLines } from "./drawn-lines.policy.ts";

test("each drawing of a line is a line, and a return and its newline are one ending also when they come apart", () => {
  const lines = new DrawnLines();
  expect(lines.push("\r1 of 3\r2 of 3")).toEqual(["", "1 of 3"]);
  expect(lines.push("\r")).toEqual(["2 of 3"]);
  expect(lines.push("")).toEqual([]);
  expect(lines.push("\n3 of 3\r\nend\n\nlast")).toEqual(["3 of 3", "end", ""]);
  expect(lines.push("", true)).toEqual(["last"]);
});
