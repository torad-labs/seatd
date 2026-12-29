import { describe, expect, test } from "bun:test";
import { PLAIN_LOOK } from "../style/_plain-look.ts";
import { plainText } from "../style/paint.policy.ts";
import { canonicalNameOf } from "./command-alias.policy.ts";
import { COMMAND_SPECS, type CommandName, isCommandName } from "./command-spec.policy.ts";
import { examplesOf } from "./help-examples.policy.ts";
import { helpCommandJson } from "./help-json.policy.ts";
import { helpBlock } from "./help-pages.policy.ts";
import type { HelpPage } from "./help-topic.policy.ts";
import { HELP_GROUPS } from "./usage.policy.ts";

/*
 * The help pages a person reads: the summary stays one screen and names the commands used most, and a
 * command's page carries its own flags and examples rather than the shared options repeated.
 */

const MOST_SUMMARY_LINES = 75;
const MOST_SUMMARY_BYTES = 3500;

function pageText(page: HelpPage): string {
  return helpBlock(page, PLAIN_LOOK).map(plainText).join("\n");
}

function commandNames(): readonly CommandName[] {
  return Object.keys(COMMAND_SPECS).filter(isCommandName);
}

function topicLineCount(summary: string, canonical: string): number {
  return summary.split("\n").filter((line) => line.startsWith(`  ${canonical} `)).length;
}

test("the one-screen summary locates every topic and executable in order", () => {
  const summary = pageText(undefined);
  const lines = summary.split("\n");
  expect(lines.length).toBeLessThanOrEqual(MOST_SUMMARY_LINES);
  expect(new TextEncoder().encode(`${summary}\n`).length).toBeLessThanOrEqual(MOST_SUMMARY_BYTES);
  expect(summary).not.toContain("--provider <program>");
  expect(summary).not.toContain("[--by <grouping>]");
  expect(summary).not.toContain("Options for every command");

  const headings = HELP_GROUPS.map(([heading]) => heading);
  const headingAt = headings.map((heading) => lines.indexOf(heading));
  expect(headingAt.every((index) => index >= 0)).toBe(true);
  expect([...headingAt].sort((a, b) => a - b)).toEqual(headingAt);
  for (const topic of [
    "start",
    "stop",
    "attach",
    "list",
    "workspace",
    "inbox",
    "workflow",
    "attemptLeases",
    "taskSignals",
  ]) {
    const internal = ["workflow", "attemptLeases", "taskSignals"].includes(topic);
    expect(topicLineCount(summary, canonicalNameOf(topic)), topic).toBe(Number(!internal));
  }
  expect(summary).toContain("  send-key ");
  const binaries = lines.find((line) => line.startsWith("Binaries:")) ?? "";
  for (const name of ["seat", "seatd-attach", "seatd-send", "seatd-pipe"]) {
    expect(binaries).toContain(name);
  }
  expect(binaries).not.toContain("seatd-workflows");
  for (const name of [
    "run",
    "build",
    "check",
    "test",
    "replay",
    "ps",
    "console",
    "inspect",
    "send",
    "choose",
    "events",
  ]) {
    expect(topicLineCount(summary, name)).toBe(1);
  }
  expect(lines.at(-1)).toBe("Run 'seatd help <command>' for flags and examples. See docs/architecture.md");
});

describe("a command's page", () => {
  test("every command's page opens with its canonical synopsis and carries its sections", () => {
    for (const command of commandNames()) {
      const page = pageText(command);
      const pageLines = page.split("\n");
      expect(pageLines[0]).toStartWith(`usage: seatd ${canonicalNameOf(command)}`);
      let aliases: string = command;
      if (canonicalNameOf(command) === command) {
        aliases = "none";
      }
      expect(page, command).toContain(`Aliases: ${aliases}`);
      expect(page).toContain("Exit codes");
      expect(page).toContain("Global options: seatd help options");
      expect(page).not.toContain("Options for every command");
      for (const example of examplesOf(command)) {
        expect(page).toContain(`  ${example.text}`);
      }
    }
  });

  test("the launch pages distinguish the required start folder from declare's default", () => {
    const start = pageText("start");
    expect(start).toContain("seatd start demo --provider bash --work-dir .");
    expect(start).toContain("needs both --provider and --work-dir");
    expect(start).not.toContain("default: your current folder");
    const declare = pageText("declare");
    expect(declare).toContain("default: your current folder");
    expect(declare).toContain("--provider <program>");
    expect(declare).toContain("what runs in the seat");
    expect(declare).toContain("<seat>");
  });

  test("the launch pages say a program can be started with --effort, and what it gets when none is given", () => {
    for (const command of ["declare", "start"] as const) {
      const page = pageText(command).replaceAll(/\s+/gu, " ");
      expect(page, command).toContain("passed to a program whose profile takes one, such as claude");
      expect(page, command).toContain("(default: the stored effort, otherwise high)");
      expect(page, command).not.toContain("never passed to the program");
    }
  });
});

test("command pages describe the accepted syntax and limits of the operation", () => {
  for (const [command, notes] of [
    ["list", ["--by <grouping>", "repo, work or group"]],
    ["taskSignals", ["enable <episode-id> <role> [parent-task-id] [--extended]"]],
    ["attach", ["Ctrl-A then d"]],
    ["sendMessage", ["For a plain shell, use type"]],
    ["type", ["use send-message"]],
    ["wait", ["assessed activity", "not its output"]],
    ["submitDraft", ["at most once", "NOT_CLEARED"]],
    ["capture", ["still works after the program has exited"]],
    [
      "fleet",
      [
        "without sending it",
        "dispatch ID ATTEMPT TEXT",
        "watch [CURSOR] --follow",
        "approve-budget ID ATTEMPT TOKENS",
        "review ID ATTEMPT --repo PATH [--check PROGRAM]",
        "changes --repo PATH [--repo PATH ...] [--diff]",
        "recent decision history",
        "seat inspection and recovery",
        "manual verification",
        "without arguments or shell code",
        "your own active assignment",
        "seat credentials only",
        "sends nothing",
        "a manager reads the same task with list or show",
      ],
    ],
    [
      "signal",
      [
        "signal <seat> <signal>",
        "leader process only",
        "is still the one it recorded as the seat's leader",
        "TERM, INT, HUP, USR1, USR2 and KILL",
        "Exit 4, NOT_SENT",
      ],
    ],
  ] as const) {
    const page = pageText(command);
    for (const note of notes) {
      expect(page, command).toContain(note);
    }
  }
});

test("--check takes a program for fleet but not for upgrade, and task-signals' timeout takes a value", () => {
  for (const [command, name, value] of [
    ["fleet", "--check", true],
    ["fleet", "--repo", true],
    ["fleet", "--diff", false],
    ["fleet", "--follow", false],
    ["upgrade", "--check", false],
    ["taskSignals", "--extended", false],
    ["taskSignals", "--jsonl", false],
    ["taskSignals", "--timeout", true],
  ] as const) {
    expect(helpCommandJson(command).flags, `${command} ${name}`).toContainEqual(
      expect.objectContaining({ name, value }),
    );
  }
});

test("isolate explains the trust boundary", () => {
  const page = pageText("isolate");
  expect(page).toContain("trusted commands");
  expect(page).toContain("--resource");
  expect(page).toContain("launch, status or reconcile");
  expect(page).not.toContain("reserve, renew");
});
