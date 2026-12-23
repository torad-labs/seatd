import { expect, test } from "bun:test";
import { commandOf, reasonOf } from "./_command-line-fixtures.ts";

test("rename keeps the source and required destination in order", () => {
  expect(commandOf("rename", "eli-1", "builder")).toEqual({ name: "rename", seat: "eli-1", to: "builder" });
  expect(reasonOf("rename", "eli-1")).toBe("missing <to>");
});
