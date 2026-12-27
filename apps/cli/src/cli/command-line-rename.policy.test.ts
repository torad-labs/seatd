import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

test("rename keeps the source and required destination in order", () => {
  expect(commandOf("rename", "lab-1", "builder")).toEqual({ name: "rename", seat: "lab-1", to: "builder" });
  expect(reasonOf("rename", "lab-1")).toBe("missing <to>");
});
