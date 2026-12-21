import { expect, test } from "bun:test";
import { commandAllows, commandCaught, isUnreadableCommand } from "./acp-permission-command.policy.ts";

/*
 * How a Bash rule's command meets the command a call runs (#135): an allow holds only for the command as written, and a
 * deny or an ask catches the command however the shell would be given it.
 */

const GIT_STATUS = { text: "git status", isPrefix: true };

test.each([
  ["the command as written", "git status --short", true],
  ["the command with doubled spacing", "git  status", false],
  ["the command quoted", '"git" status', false],
  ["the command chained", "git status; rm x", false],
] as const)("a prefix allow: %s", (_name, command, expected) => {
  expect(commandAllows(command, GIT_STATUS)).toBe(expected);
});

test.each([
  ["doubled spacing", "git  status"],
  ["a tab", "git\tstatus --short"],
  ["a quoted word", '"git" status'],
  ["a word quoted in parts", "g'i't st\"a\"tus"],
  ["an escaped word", "g\\it status"],
  ["sudo with an option", "sudo -E git status"],
  ["a wrapper by its path", "/usr/bin/env git status"],
  ["env with an option that takes a value", "env -u PAGER git status"],
  ["sudo with a user", "sudo -u root git status"],
  ["nice with a long option and its value", "nice --adjustment 5 git status"],
  ["wrappers by their paths", "/usr/bin/sudo -E /usr/bin/env -i git status"],
  ["env with an option and an assignment", "env -i HOME=/x git status"],
  ["nice with a priority", "nice -n 5 git status"],
  ["timeout with a duration", "timeout 10s git status"],
  ["a program's path", "/usr/bin/git status"],
  ["another part of the command", "ls && GIT_DIR=x git status"],
  ["another letter case", "GIT Status"],
] as const)("a prefix deny catches %s", (_name, command) => {
  expect(commandCaught(command, GIT_STATUS)).toBe(true);
});

test.each([
  ["a wrapper's own rule", "env", "env git status"],
  ["a wrapper's own rule behind another", "env", "sudo env -i git status"],
  ["sudo's own rule", "sudo", "sudo rm x"],
  ["a rule naming a program by its path", "/usr/bin/git", "/usr/bin/git status"],
  ["an assignment's own rule", "FOO=1 make", "FOO=1 make all"],
] as const)("a prefix deny keeps %s", (_name, rule, command) => {
  expect(commandCaught(command, { text: rule, isPrefix: true })).toBe(true);
});

test("a deny reads a wrapped command thousands of words long, wherever the command begins", () => {
  const files = Array.from({ length: 20_000 }, (_, index) => `f${index}`).join(" ");
  expect(commandCaught(`sudo -u root xargs ${files}`, { text: "xargs", isPrefix: true })).toBe(true);
  expect(commandCaught(`sudo -u root ls ${files}`, { text: "git status", isPrefix: true })).toBe(false);
});

test("a deny does not catch another command or a longer word", () => {
  expect(commandCaught("git log", GIT_STATUS)).toBe(false);
  expect(commandCaught("git statusx", GIT_STATUS)).toBe(false);
  expect(commandCaught(undefined, GIT_STATUS)).toBe(false);
});

test.each([
  ["a variable", "$CMD status", true],
  ["a variable inside a word", "git$IFS status", true],
  ["a substitution", "$(echo git) status", true],
  ["backticks", "`echo git` status", true],
  ["eval", 'eval "git status"', true],
  ["source", "source ./run.sh", true],
  ["a dot", ". ./run.sh", true],
  ["sh -c", "sh -c 'git status'", true],
  ["bash -lc", "bash -lc 'git status'", true],
  ["a command that could not be read", undefined, true],
  ["a plain command", "git status --short", false],
  ["a plain chain", "ls && git log", false],
  ["a path with a dot in it", "./run.sh", false],
] as const)("unreadable: %s", (_name, command, expected) => {
  expect(isUnreadableCommand(command)).toBe(expected);
});
