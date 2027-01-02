import { expect, test } from "bun:test";
import { callbacksFor, type DesktopHook, preToolHooksOf } from "./acp-desktop-hooks.policy.ts";
import { wireObject } from "./acp-json.policy.ts";

/* Which of Desktop's hooks take a call, read from a matcher as Claude Code reads it. */

const START = "mcp__ccd_session__start_session";
const HAND_OFF = "mcp__ccd_session__hand_off_to_session";

function hooksOf(
  matchers: readonly string[],
  log: (line: string) => void = (): void => undefined,
): readonly DesktopHook[] {
  const entries = matchers.map((matcher) => ({ matcher, hookCallbackIds: [matcher] }));
  return preToolHooksOf(wireObject([["hooks", wireObject([["PreToolUse", entries]])]]), log);
}

const cases: readonly (readonly [matcher: string, tool: string, isTaken: boolean])[] = [
  ["", START, true],
  ["*", START, true],
  [START, START, true],
  [START, `${START}_later`, false],
  [`${START}|${HAND_OFF}`, HAND_OFF, true],
  [`${START} | ${HAND_OFF}`, HAND_OFF, true],
  [`${START}, ${HAND_OFF}`, HAND_OFF, true],
  ["mcp__a-b__x", "mcp__a-b__x", true],
  ["mcp__a-b__x", "mcp__a-b__x_all", false],
  [`${START}|^Workflow$`, START, true],
  [`${START}|^Workflow$`, "Workflow", true],
  [`${START}|^Workflow$`, "WorkflowRun", false],
  ["mcp__ccd_.*", START, true],
  ["mcp__ccd_.*", "mcp__other__tool", false],
];

test("a matcher takes the calls Claude Code would run its hook for", () => {
  for (const [matcher, tool, isTaken] of cases) {
    expect(callbacksFor(hooksOf([matcher]), tool).length === 1, `${matcher} on ${tool}`).toBe(isTaken);
  }
});

test("a matcher that cannot be read is told of and left out, and the others still run", () => {
  const lines: string[] = [];
  const hooks = hooksOf(["mcp__(a", START], (line) => {
    lines.push(line);
  });
  expect(callbacksFor(hooks, START).map(({ id }) => id)).toEqual([START]);
  expect(lines).toHaveLength(1);
});
