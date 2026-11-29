import { expect, test } from "bun:test";
import type { HookRunOutcome } from "./acp-hook-edge.types.ts";
import { hookDecisionOf } from "./acp-hook-output.policy.ts";

/*
 * A command hook's ending read as Claude Code reads it, as Splice's /login hook relies on: exit 2 blocks with stderr,
 * a JSON decision on stdout blocks or adds context, plain stdout is context only for UserPromptSubmit and
 * SessionStart, and any other exit, a timeout or a hook that never started is passed over.
 */

function ended(exitCode: number | undefined, stdout = "", stderr = ""): HookRunOutcome {
  return { exitCode, stdout, stderr, isTimedOut: false };
}

test("Splice's /login hook blocks the prompt with its reason through a JSON decision", () => {
  const stdout = JSON.stringify({
    decision: "block",
    reason: "Opened splice's accounts page in your browser.",
  });
  expect(hookDecisionOf(ended(0, stdout), true)).toEqual({
    isBlocking: true,
    reason: "Opened splice's accounts page in your browser.",
    context: undefined,
  });
});

test("exit 2 blocks with stderr as the reason; continue false blocks with its stop reason", () => {
  expect(hookDecisionOf(ended(2, "ignored", "  no keys in prompts \n"), true)).toEqual({
    isBlocking: true,
    reason: "no keys in prompts",
    context: undefined,
  });
  expect(
    hookDecisionOf(ended(0, JSON.stringify({ continue: false, stopReason: "halted" })), true),
  ).toMatchObject({
    isBlocking: true,
    reason: "halted",
  });
});

test("additionalContext and, for prompt and start events, plain stdout are context for the model", () => {
  const json = JSON.stringify({
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "splice login: signed in" },
  });
  expect(hookDecisionOf(ended(0, json), true)).toEqual({
    isBlocking: false,
    reason: undefined,
    context: "splice login: signed in",
  });
  expect(hookDecisionOf(ended(0, "branch main is dirty\n"), true).context).toBe("branch main is dirty");
  expect(hookDecisionOf(ended(0, "tool hook chatter"), false).context).toBeUndefined();
});

test("any other exit, a timeout or a hook that never started changes nothing", () => {
  const passed = { isBlocking: false, reason: undefined, context: undefined };
  expect(hookDecisionOf(ended(1, JSON.stringify({ decision: "block", reason: "x" })), true)).toEqual(passed);
  expect(hookDecisionOf({ exitCode: undefined, stdout: "", stderr: "", isTimedOut: true }, true)).toEqual(
    passed,
  );
  expect(hookDecisionOf(ended(undefined, "", "spawn failed"), true)).toEqual(passed);
});
