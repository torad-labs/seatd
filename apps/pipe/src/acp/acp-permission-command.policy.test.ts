import { expect, test } from "bun:test";
import { commandAllows, commandCaught, isUnreadableCommand } from "./acp-permission-command.policy.ts";

/*
 * How a Bash rule's command meets the command a call runs (#135): an allow holds only for the command as written, and a
 * deny or an ask catches the command however the shell would be given it.
 */

const GIT_STATUS = { text: "git status", isPrefix: true };
const RM = { text: "rm", isPrefix: true };
/** Commands that run `rm x`, each in its own way. */
const RUNS_RM = [
  "if rm x; then ls; fi",
  "if true; then rm -rf x; fi",
  "if false; then ls; elif rm x; then ls; fi",
  "if false; then ls; else rm x; fi",
  "while rm x; do ls; done",
  "until rm x; do ls; done",
  "for f in a b; do rm x; done",
  "for f in a b\ndo\n  rm x\ndone",
  "case x in x) rm y ;; esac",
  "{ rm x; }",
  "(rm x)",
  "! rm x",
  "time -p rm x",
  "f() { rm x; }; f",
  "function f { ! rm x; }; f",
  "if ! sudo -u root rm x; then ls; fi",
  "if true; then FOO=1 rm x; fi",
  "if true; then \\\n rm x; fi",
  "# don't stop\nif true; then rm x; fi\necho 'done'",
  "cat <<EOF\ndon't\nEOF\nif true; then rm x; fi; echo 'done'",
  "2>/dev/null rm x",
  "if true; then &>log rm x; fi",
  "bash -c 'rm x'",
  "bash --norc -c 'rm x'",
  "/bin/bash -euo pipefail --rcfile /dev/null -c 'ls; if true; then rm x; fi'",
  "sudo bash --norc -c 'if true; then rm x; fi'",
  "bash \\\n -c 'if true; then rm x; fi'",
  "if true; then r\\\nm x; fi",
  "echo \\\\\nrm x",
  "# a note \\\nrm x",
  "fish --command 'if true; then rm x; fi'",
  "if true; then 2>a\\ b rm x; fi",
  "echo \\ #'a\nb'; if true; then rm x; fi; echo 'c'",
] as const;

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

test("a prefix deny follows the program through shell spelling, keywords, redirections, wrappers and option arguments", () => {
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
  for (const command of RUNS_RM) {
    expect(commandCaught(command, RM), command).toBe(true);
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

test("a deny does not catch another command, a longer word, or a keyword in an argument, a message or a comment", () => {
  expect(commandCaught("git log", GIT_STATUS)).toBe(false);
  expect(commandCaught("git statusx", GIT_STATUS)).toBe(false);
  expect(commandCaught(undefined, GIT_STATUS)).toBe(false);
  for (const command of [
    "echo then rm",
    "grep do file rm",
    "for rm in a b; do ls; done",
    "git commit -m 'Fix the loop\n\nthen rm the file; do rm it'",
    'git commit -m "Wait; then rm"',
    "ls # do rm x",
    "[ ! -f rm ]",
    "echo x >out rm",
    "cat <in rm",
    "bash --norc clean.sh rm",
    "./run.sh -c rm",
  ]) {
    expect(commandCaught(command, RM), command).toBe(false);
    expect(isUnreadableCommand(command), command).toBe(false);
  }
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
    ["bash -c after other options", "bash --norc -o pipefail -c 'git status'", true],
    ["bash -c on the next line", "bash \\\n -c 'git status'", true],
    ["fish --command", "fish --command 'git status'", true],
    ["bash -c run by another program", "find . -exec bash --norc -c 'git status' +", true],
    ["a command that could not be read", undefined, true],
    ["a plain command", "git status --short", false],
    ["a plain chain", "ls && git log", false],
    ["a path with a dot in it", "./run.sh", false],
  ] as const) {
    expect(isUnreadableCommand(command), name).toBe(expected);
  }
});
