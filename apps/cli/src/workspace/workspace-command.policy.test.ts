import { expect, test } from "bun:test";
import { parseWorkspaceCommand } from "./workspace-command.policy.ts";

test("workspace launch arguments after the terminator remain literal program arguments", () => {
  const multiline = ["first", "$(literal); <>", "last"].join("\n");
  const argv = ["/bin/cat", "--new-flag", multiline, "--root", "program-root"];
  const parsed = parseWorkspaceCommand([
    "--root",
    "/daemon",
    "workspace",
    "pane-launch",
    "work",
    "pane",
    "seat",
    "--",
    ...argv,
  ]);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok || parsed.value === undefined || !("action" in parsed.value)) {
    throw new Error("launch was not parsed");
  }
  expect(parsed.value.argv).toEqual(argv);
  expect(parsed.value.root).toBe("/daemon");
});
test("workspace usage failures retain JSON intent and an actionable reason", () => {
  const parsed = parseWorkspaceCommand(["--json", "workspace", "pane-split", "work"]);
  expect(parsed.ok).toBe(false);
  if (parsed.ok) {
    throw new Error("incomplete split was accepted");
  }
  expect(parsed.error.isJson).toBe(true);
  expect(parsed.error.reason).toContain("operands");
});
test("workspace dispatch preserves literal program names used by existing commands", () => {
  expect(parseWorkspaceCommand(["start", "workspace", "--provider", "/bin/cat"])).toEqual({
    ok: true,
    value: undefined,
  });
  expect(parseWorkspaceCommand(["sendMessage", "work", "workspace"])).toEqual({ ok: true, value: undefined });
});
