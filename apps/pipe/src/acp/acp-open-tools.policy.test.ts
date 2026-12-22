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

test.each(SCHEDULE_STEPS)("%s means the open schedule call, never a command", (description) => {
  const open: Map<string, OpenTool> = new Map([
    ["command", COMMAND],
    ["timer", TIMER],
  ]);
  expect(backgroundedToolOf(open, description)).toBe("timer");
});

test.each(SCHEDULE_STEPS)("%s with no schedule call open closes nothing", (description) => {
  const open: Map<string, OpenTool> = new Map([["command", COMMAND]]);
  expect(backgroundedToolOf(open, description)).toBeUndefined();
});

test("a command step never closes the one open call that is not a command", () => {
  const open: Map<string, OpenTool> = new Map([["search", SEARCH]]);
  expect(backgroundedToolOf(open, "bun test")).toBeUndefined();
});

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

test("a recurring schedule settles its own call when another schedule started first", () => {
  const open = new Map([
    ["first", cronTool("0 3 * * *", "Check A")],
    ["second", cronTool("0 4 * * *", "Check B")],
  ]);
  expect(backgroundedToolOf(open, "Cron: 0 4 * * *, Prompt: Check B")).toBe("second");
  expect(backgroundedToolOf(open, "Cron: 0 5 * * *, Prompt: Check C")).toBeUndefined();
  open.set("duplicate", cronTool("0 4 * * *", "Check B"));
  expect(backgroundedToolOf(open, "Cron: 0 4 * * *, Prompt: Check B")).toBeUndefined();
});

test("the only outstanding scheduler can settle when agy rewords the task description", () => {
  const open = new Map([["only", cronTool("0 3 * * *", "Check A")]]);
  expect(backgroundedToolOf(open, "Cron: 0 3 * * *, Prompt: Check A (once)")).toBe("only");
});

test("two open commands are both left open, whatever the task is described as", () => {
  const open: Map<string, OpenTool> = new Map([
    ["first", COMMAND],
    ["second", { ...COMMAND, title: "sleep 300" }],
  ]);
  // The description is the second call's title to the letter, and still chooses nothing.
  expect(backgroundedToolOf(open, "sleep 300")).toBeUndefined();
  expect(backgroundedToolOf(open, undefined)).toBeUndefined();
});

test("the one open command is settled, since nothing was chosen", () => {
  const open: Map<string, OpenTool> = new Map([
    ["search", SEARCH],
    ["only", COMMAND],
  ]);
  expect(backgroundedToolOf(open, "a description that matches no title")).toBe("only");
});

test("the call the task is known to be of is the answer when it is open, and nothing else ever is", () => {
  const open: Map<string, OpenTool> = new Map([
    ["first", COMMAND],
    ["second", COMMAND],
  ]);
  expect(backgroundedToolOf(open, "bun test", "second")).toBe("second");
  // The task's own call is no longer open: the one command left is not taken for it.
  open.delete("second");
  expect(backgroundedToolOf(open, "bun test", "second")).toBeUndefined();
});
