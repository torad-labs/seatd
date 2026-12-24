import { expect, test } from "bun:test";
import { commandAllows, commandCaught, isUnreadableCommand } from "./acp-permission-command.policy.ts";

/*
 * How a Bash rule's command meets the command a call runs (#135): an allow holds only for the command as written, and a
 * deny or an ask catches the command however the shell would be given it.
 */

const GIT_STATUS = { text: "git status", isPrefix: true };

test("a prefix allow requires the plain command as written", () => {
  for (const [name, command, expected] of [
    ["the command as written", "git status --short", true],
    ["the command with doubled spacing", "git  status", false],
    ["the command quoted", '"git" status', false],
    ["the command chained", "git status; rm x", false],
  ] as const) {
    expect(commandAllows(command, GIT_STATUS), name).toBe(expected);
  }
});

test("a prefix deny follows the program through shell spelling, wrappers and option arguments", () => {
  for (const [name, command] of [
    ["doubled spacing", "git  status"],
    ["a tab", "git\tstatus --short"],
    ["a quoted word", '"git" status'],
    ["a word quoted in parts", "g'i't st\"a\"tus"],
    ["an escaped word", "g\\it status"],
    ["a program's path", "/usr/bin/git status"],
    ["another part of the command", "ls && GIT_DIR=x git status"],
    ["another letter case", "GIT Status"],
    ["sudo with an option", "sudo -E git status"],
    ["a wrapper by its path", "/usr/bin/env git status"],
    ["env with an option that takes a value", "env -u PAGER git status"],
    ["sudo with a user", "sudo -u root git status"],
    ["nice with a long option and its value", "nice --adjustment 5 git status"],
    ["wrappers by their paths", "/usr/bin/sudo -E /usr/bin/env -i git status"],
    ["env with an option and an assignment", "env -i HOME=/x git status"],
    ["nice with a priority", "nice -n 5 git status"],
    ["timeout with a duration", "timeout 10s git status"],
  ] as const) {
    expect(commandCaught(command, GIT_STATUS), name).toBe(true);
  }
});

test("denying a wrapper, path or assignment itself still covers the command", () => {
  for (const [name, rule, command] of [
    ["a wrapper's own rule", "env", "env git status"],
    ["a wrapper's own rule behind another", "env", "sudo env -i git status"],
    ["sudo's own rule", "sudo", "sudo rm x"],
    ["a rule naming a program by its path", "/usr/bin/git", "/usr/bin/git status"],
    ["an assignment's own rule", "FOO=1 make", "FOO=1 make all"],
  ] as const) {
    expect(commandCaught(command, { text: rule, isPrefix: true }), name).toBe(true);
  }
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

test("a missing command or one rewritten by the shell cannot be read as a literal", () => {
  for (const [name, command, expected] of [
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
  ] as const) {
    expect(isUnreadableCommand(command), name).toBe(expected);
  }
});
