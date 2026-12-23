import { expect, test } from "bun:test";
import { terminalCommand, terminalLaunchOf } from "./terminal-command.policy.ts";

const ARGUMENTS = 3;
const TWICE = ["--group", "a", "--group", "b", "--", "cat"];
const SELF = { path: "/bin/seatd-pipe", leadingArgs: ["pipe"] };

test("what the launcher starts reads back as what it was given, whatever the program's own flags are", () => {
  const launch = {
    root: "/run/seatd",
    group: "batch",
    argv: ["/bin/codex", "--root", "x", "--", "y"],
  } as const;
  const command = terminalCommand(SELF, launch);
  expect(command.slice(0, ARGUMENTS)).toEqual(["/bin/seatd-pipe", "pipe", "--terminal"]);
  expect(terminalLaunchOf(command.slice(ARGUMENTS))).toEqual(launch);
  const rootless = { root: undefined, group: undefined, argv: ["cat"] } as const;
  expect(terminalLaunchOf(terminalCommand(SELF, rootless).slice(ARGUMENTS))).toEqual(rootless);
});

test("anything else is refused", () => {
  for (const args of [[], ["--"], ["cat"], ["--root", "--", "cat"], ["--other", "x", "--", "cat"], TWICE]) {
    expect(terminalLaunchOf(args)).toBeUndefined();
  }
});
