import { expect, test } from "bun:test";
import { backgroundedToolOf } from "./acp-open-tools.policy.ts";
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
