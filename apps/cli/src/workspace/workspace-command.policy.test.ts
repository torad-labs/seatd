import { expect, test } from "bun:test";
import { parseWorkspaceCommand } from "./workspace-command.policy.ts";

test("launch arguments after the terminator stay literal, and so does the word workspace in another command", () => {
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
  for (const other of [
    ["start", "workspace", "--provider", "/bin/cat"],
    ["sendMessage", "work", "workspace"],
  ]) {
    expect(parseWorkspaceCommand(other), other.join(" ")).toEqual({ ok: true, value: undefined });
  }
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
