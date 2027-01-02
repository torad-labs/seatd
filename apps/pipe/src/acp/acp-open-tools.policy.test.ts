import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { backgroundedToolOf, openToolOf } from "./acp-open-tools.policy.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";

/*
 * Which open call `agy`'s transcript means when it says one went to the background. A wrong answer closes a call
 * that still runs in the foreground, and its turn can then end under it.
 */

const COMMAND: OpenTool = { name: "run_command", title: "bun test", kind: "execute" };
const TIMER: OpenTool = { name: "schedule", title: "Timer", kind: "other" };
const SEARCH: OpenTool = { name: "mcp_exa_web_search", title: "search", kind: "other" };
const SCHEDULE_STEPS = ["Timer: 4m, Prompt: Check the build", "Cron: 25 * * * *, Prompt: Check the build"];

test("a workflow run is told from other open calls by its own description, or not at all", () => {
  const run = (description: string): OpenTool =>
    openToolOf({ name: "run_workflow", title: "Run", rawInput: wireObject([["Description", description]]) });
  const open: Map<string, OpenTool> = new Map([
    ["search", SEARCH],
    ["first", run("Audit")],
  ]);
  expect(backgroundedToolOf(open, "Audit")).toBe("first");
  open.set("command", COMMAND).set("second", run("Fix"));
  expect(backgroundedToolOf(open, "Fix\nmore")).toBe("second");
  expect(backgroundedToolOf(open, "bun test")).toBeUndefined();
  open.set("third", run("Fix"));
  expect(backgroundedToolOf(open, "Fix")).toBeUndefined();
});

function cronTool(cron: string, prompt: string): OpenTool {
  return openToolOf({
    ...TIMER,
    rawInput: wireObject([
      ["CronExpression", cron],
      ["Prompt", prompt],
    ]),
  });
}

test("schedule markers never pick another open tool and only a unique schedule can settle", () => {
  const open: Map<string, OpenTool> = new Map([
    ["search", SEARCH],
    ["command", COMMAND],
    ["timer", TIMER],
  ]);
  for (const description of SCHEDULE_STEPS) {
    expect(backgroundedToolOf(open, description), description).toBe("timer");
    open.delete("timer");
    expect(backgroundedToolOf(open, description), description).toBeUndefined();
    open.set("timer", TIMER);
  }
  open.clear();
  open.set("first", cronTool("0 3 * * *", "Check A"));
  expect(backgroundedToolOf(open, "Cron: 0 3 * * *, Prompt: Check A (once)")).toBe("first");
  open.set("second", cronTool("0 4 * * *", "Check B"));
  expect(backgroundedToolOf(open, "Cron: 0 4 * * *, Prompt: Check B")).toBe("second");
  expect(backgroundedToolOf(open, "Cron: 0 5 * * *, Prompt: Check C")).toBeUndefined();
  open.set("duplicate", cronTool("0 4 * * *", "Check B"));
  expect(backgroundedToolOf(open, "Cron: 0 4 * * *, Prompt: Check B")).toBeUndefined();
});

test("a bound command cannot fall back to a sole neighbour, while an unbound task needs exactly one candidate", () => {
  const open: Map<string, OpenTool> = new Map([["search", SEARCH]]);
  expect(backgroundedToolOf(open, "bun test")).toBeUndefined();
  open.set("first", COMMAND);
  expect(backgroundedToolOf(open, "a description that matches no title")).toBe("first");
  expect(backgroundedToolOf(open, undefined)).toBe("first");
  open.set("second", { ...COMMAND, title: "sleep 300" });
  expect(backgroundedToolOf(open, "sleep 300")).toBeUndefined();
  expect(backgroundedToolOf(open, undefined)).toBeUndefined();
  open.delete("search");
  open.set("second", COMMAND);
  expect(backgroundedToolOf(open, "bun test", "second")).toBe("second");
  open.delete("second");
  expect(backgroundedToolOf(open, "bun test", "second")).toBeUndefined();
  expect(backgroundedToolOf(open, "bun test")).toBe("first");
});
