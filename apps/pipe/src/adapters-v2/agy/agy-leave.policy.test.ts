import { expect, test } from "bun:test";
import { needsLeave } from "./agy-leave.policy.ts";

test("only reads go unasked, and edits in a mode that accepts them", () => {
  expect(needsLeave("view_file", "default")).toBe(false);
  expect(needsLeave("write_to_file", "default")).toBe(true);
  expect(needsLeave("write_to_file", "acceptEdits")).toBe(false);
  expect(needsLeave("run_command", "acceptEdits")).toBe(true);
  expect(needsLeave("a_tool_agy_adds_later", "acceptEdits")).toBe(true);
});
