import { describe, expect, test } from "bun:test";
import { PLAIN_LOOK } from "../style/look.policy.ts";
import { plainText } from "../style/paint.policy.ts";
import { canonicalNameOf } from "./command-alias.policy.ts";
import { COMMAND_SPECS, type CommandName, isCommandName } from "./command-spec.policy.ts";
import { examplesOf } from "./help-examples.policy.ts";
import { helpCommandJson } from "./help-json.policy.ts";
import { helpBlock } from "./help-pages.policy.ts";
import type { HelpPage } from "./help-topic.policy.ts";
import { HELP_GROUPS } from "./usage.policy.ts";

/*
 * The help pages a person reads: the summary stays one screen and names every command once, and a
 * command's page carries its own flags and examples rather than the shared options repeated.
 */

const MOST_SUMMARY_LINES = 74;
const MOST_SUMMARY_BYTES = 3400;
/** The lines of the first-seat quick start, after its heading. */
const QUICK_START_LINE_COUNT = 4;

function pageText(page: HelpPage): string {
  return helpBlock(page, PLAIN_LOOK).map(plainText).join("\n");
}

function commandNames(): readonly CommandName[] {
  return Object.keys(COMMAND_SPECS).filter(isCommandName);
}

function topicLineCount(summary: string, canonical: string): number {
  return summary.split("\n").filter((line) => line.startsWith(`  ${canonical} `)).length;
}

describe("the top-level summary's size and topics", () => {
  const summary = pageText(undefined);
  const lines = summary.split("\n");

  test("is one screen: at most 74 lines and 3,400 bytes", () => {
    expect(lines.length).toBeLessThanOrEqual(MOST_SUMMARY_LINES);
    expect(new TextEncoder().encode(`${summary}\n`).length).toBeLessThanOrEqual(MOST_SUMMARY_BYTES);
  });

  test("names every topic exactly once, under its group's heading, headings in order", () => {
    const headings = HELP_GROUPS.map(([heading]) => heading);
    const headingAt = headings.map((heading) => lines.indexOf(heading));
    expect(headingAt.every((index) => index >= 0)).toBe(true);
    expect([...headingAt].sort((a, b) => a - b)).toEqual(headingAt);
    for (const topic of [...commandNames(), "workspace", "inbox", "workflow"]) {
      expect(topicLineCount(summary, canonicalNameOf(topic))).toBe(1);
    }
  });
});

describe("the top-level summary's quick start and pointers", () => {
  const summary = pageText(undefined);
  const lines = summary.split("\n");

  test("shows a first shell seat in four lines, with real syntax", () => {
    const at = lines.indexOf("First seat");
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 1 + QUICK_START_LINE_COUNT)).toEqual([
      "  seatd start demo --provider bash --work-dir .",
      "  seatd type demo --enter 'echo hello'",
      "  seatd read-screen demo",
      "  seatd stop demo",
    ]);
  });

  test("names the sibling binaries with the holder before the daemon, and ends with the pointers", () => {
    const binaries = lines.find((line) => line.startsWith("Binaries:")) ?? "";
    for (const name of ["seat", "seatd-attach", "seatd-send", "seatd-pipe", "seatd-daemon", "seatd-holder"]) {
      expect(binaries).toContain(name);
    }
    expect(binaries).toContain("seatd-workflows");
    expect(binaries.indexOf("seatd-holder")).toBeLessThan(binaries.indexOf("seatd-daemon"));
    expect(lines.at(-1)).toBe("Run 'seatd help <command>' for flags and examples. See docs/architecture.md");
  });

  test("carries no command synopses: it is a map, not the reference", () => {
    expect(summary).not.toContain("--provider <program>");
    expect(summary).not.toContain("[--by <grouping>]");
    expect(summary).not.toContain("Options for every command");
  });
});

describe("a command's page", () => {
  test("every command's page opens with its canonical synopsis and carries its sections", () => {
    for (const command of commandNames()) {
      const page = pageText(command);
      const pageLines = page.split("\n");
      expect(pageLines[0]).toStartWith(`usage: seatd ${canonicalNameOf(command)}`);
      expect(page).toContain("Aliases:");
      expect(page).toContain("Exit codes");
      expect(page).toContain("Global options: seatd help options");
      expect(page).not.toContain("Options for every command");
      for (const example of examplesOf(command)) {
        expect(page).toContain(`  ${example.text}`);
      }
    }
  });

  test("start's page says a new seat needs --provider and --work-dir, with no folder default", () => {
    const start = pageText("start");
    expect(start).toContain("seatd start demo --provider bash --work-dir .");
    expect(start).toContain("needs both --provider and --work-dir");
    expect(start).not.toContain("default: your current folder");
    expect(pageText("declare")).toContain("default: your current folder");
  });

  test("describes the command's own flags, --provider included", () => {
    const list = pageText("list");
    expect(list).toContain("--by <grouping>");
    expect(list).toContain("repo, work or group");
    const declare = pageText("declare");
    expect(declare).toContain("--provider <program>");
    expect(declare).toContain("what runs in the seat");
    expect(declare).toContain("<seat>");
  });
});

describe("fleet help", () => {
  test("distinguishes recording work from sending it and shows how to review an attempt", () => {
    const page = pageText("fleet");
    expect(page).toContain("without sending it");
    expect(page).toContain("dispatch ID ATTEMPT TEXT");
    expect(page).toContain("watch [CURSOR] --follow");
    expect(page).toContain("approve-budget ID ATTEMPT TOKENS");
    expect(page).toContain("review ID ATTEMPT --repo PATH [--check PROGRAM]");
    expect(page).toContain("changes --repo PATH [--repo PATH ...] [--diff]");
    expect(page).toContain("recent decision history");
    expect(page).toContain("seat inspection and recovery");
    expect(page).toContain("manual verification");
    expect(page).toContain("without arguments or shell code");
    expect(page).not.toContain("newer release");
  });

  test("scripts can distinguish fleet's executable from upgrade's switch and task-signals' timeout", () => {
    expect(helpCommandJson("fleet").flags).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "--check", value: true }),
        expect.objectContaining({ name: "--repo", value: true }),
        expect.objectContaining({ name: "--diff", value: false }),
        expect.objectContaining({ name: "--follow", value: false }),
      ]),
    );
    expect(helpCommandJson("upgrade").flags).toContainEqual(
      expect.objectContaining({ name: "--check", value: false }),
    );
    expect(pageText("taskSignals")).toContain("enable <episode-id> <role> [parent-task-id] [--extended]");
    expect(helpCommandJson("taskSignals").flags).toContainEqual(
      expect.objectContaining({ name: "--extended", value: false }),
    );
    expect(helpCommandJson("taskSignals").flags).toContainEqual(
      expect.objectContaining({ name: "--jsonl", value: false }),
    );
    expect(helpCommandJson("taskSignals").flags).toContainEqual(
      expect.objectContaining({ name: "--timeout", value: true }),
    );
  });
});

describe("terminal and messaging help", () => {
  test("spells the detach chord out on attach's page", () => {
    expect(pageText("attach")).toContain("Ctrl-A then d");
  });

  test("says which of send-message and type to use, and what wait watches", () => {
    expect(pageText("sendMessage")).toContain("For a plain shell, use type");
    expect(pageText("type")).toContain("use send-message");
    expect(pageText("wait")).toContain("assessed activity");
    expect(pageText("wait")).toContain("not its output");
  });

  test("capture's page says it still works after the program has exited, while list shows the seat", () => {
    expect(pageText("capture")).toContain("still works after the program has exited");
  });

  test("send-message's page names its legacy alias; list has none to name", () => {
    expect(pageText("sendMessage")).toContain("Aliases: sendMessage");
    expect(pageText("list")).toContain("Aliases: none");
  });
});

describe("signal's page", () => {
  test("says it reaches the leader only, by recorded life, by name, and what exit 4 means", () => {
    const text = pageText("signal");
    expect(text).toContain("signal <seat> <signal>");
    expect(text).toContain("leader process only");
    expect(text).toContain("is still the one it recorded as the seat's leader");
    expect(text).toContain("TERM, INT, HUP, USR1, USR2 and KILL");
    expect(text).toContain("Exit 4, NOT_SENT");
  });
});

describe("the options page", () => {
  test("prints the global options once, in their panel, --no-color among them", () => {
    const page = pageText("options");
    expect(page).toContain("Options for every command");
    for (const option of ["--remote", "--json", "--root", "--color", "--no-color", "--help"]) {
      expect(page).toContain(option);
    }
    expect(page).toContain("Exit codes");
  });
});

test("isolate explains the trust boundary", () => {
  const page = pageText("isolate");
  expect(page).toContain("trusted commands");
  expect(page).toContain("--resource");
  expect(page).toContain("launch, status or reconcile");
  expect(page).not.toContain("reserve, renew");
});
