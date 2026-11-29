import type { JsonRecord } from "./acp.types.ts";
import type { HookRunOutcome } from "./acp-hook-edge.types.ts";
import { jsonObjectOf } from "./acp-hook-settings.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What a Claude Code command hook's ending says, read as Claude Code reads it. Exit 0 with a JSON object on stdout is a
 * decision: `decision: "block"` with a `reason`, or `continue: false` with a `stopReason`, blocks; `hookSpecificOutput.
 * additionalContext` adds context. Exit 0 with plain stdout adds that text as context on UserPromptSubmit and
 * SessionStart only. Exit 2 blocks with stderr as the reason. Any other exit, a timeout or a command that never
 * started is a non-blocking error: the hook is passed over, as Claude Code goes on without it.
 */

/** A UserPromptSubmit block that gave no reason. */
const UNSAID_BLOCK = "A UserPromptSubmit hook blocked this prompt.";
const BLOCKING_EXIT = 2;

/** What one hook's ending decided. */
interface HookDecision {
  readonly isBlocking: boolean;
  readonly reason: string | undefined;
  readonly context: string | undefined;
}

const PASSED_OVER: HookDecision = { isBlocking: false, reason: undefined, context: undefined };

function nonEmpty(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (trimmed === undefined || trimmed.length === 0) {
    return undefined;
  }
  return trimmed;
}

function decisionOfJson(output: JsonRecord): HookDecision {
  const context = nonEmpty(stringField(recordField(output, "hookSpecificOutput"), "additionalContext"));
  if (stringField(output, "decision") === "block") {
    return { isBlocking: true, reason: nonEmpty(stringField(output, "reason")), context };
  }
  if (output.continue === false) {
    return { isBlocking: true, reason: nonEmpty(stringField(output, "stopReason")), context };
  }
  return { isBlocking: false, reason: undefined, context };
}

/** What a hook's ending decided; `isContextEvent` takes plain stdout as context (UserPromptSubmit, SessionStart). */
function hookDecisionOf(outcome: HookRunOutcome, isContextEvent: boolean): HookDecision {
  if (outcome.exitCode === BLOCKING_EXIT) {
    return { isBlocking: true, reason: nonEmpty(outcome.stderr), context: undefined };
  }
  if (outcome.exitCode !== 0) {
    return PASSED_OVER;
  }
  const output = jsonObjectOf(outcome.stdout.trim());
  if (output !== undefined) {
    return decisionOfJson(output);
  }
  if (!isContextEvent) {
    return PASSED_OVER;
  }
  return { isBlocking: false, reason: undefined, context: nonEmpty(outcome.stdout) };
}

/** What hooks gave the model, as the text block sent ahead of the prompt, as Claude Code wraps hook context. */
function hookContextBlockOf(parts: readonly string[]): JsonRecord {
  return { type: "text", text: `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>\n\n` };
}

/** The context several hooks gave, in the order they ran; none when none gave any. */
function joinedContextOf(decisions: readonly HookDecision[]): string | undefined {
  const parts = decisions.map((decision) => decision.context).filter((part) => part !== undefined);
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join("\n\n");
}

export type { HookDecision };
export { hookContextBlockOf, hookDecisionOf, joinedContextOf, UNSAID_BLOCK };
