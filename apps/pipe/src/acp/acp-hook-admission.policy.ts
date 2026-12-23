import type { JsonRecord } from "./acp.types.ts";
import {
  type HookDecision,
  hookContextBlockOf,
  joinedContextOf,
  UNSAID_BLOCK,
} from "./acp-hook-output.policy.ts";
import type { HookSessionState, PromptVerdict } from "./acp-hooks.types.ts";

/*
 * What a typed prompt's UserPromptSubmit run means for the queue: a prompt whose hooks have not finished, or that they
 * blocked, is held (never interrupts a running `agy` turn on `priority: "now"`); an allowed one carries what its hooks,
 * and SessionStart's before them, gave the model. A line no hook reads is never held.
 */

/** The verdict of one prompt's hooks: blocked when any blocked, with the first reason given. */
function promptVerdictOf(decisions: readonly HookDecision[]): PromptVerdict {
  const blocking = decisions.filter((decision) => decision.isBlocking);
  if (blocking.length > 0) {
    return { kind: "block", reason: blocking.find((decision) => decision.reason)?.reason ?? UNSAID_BLOCK };
  }
  return { kind: "allow", context: joinedContextOf(decisions) };
}

/** Whether the queued `line` waits on its hooks, or was blocked by them, and so must not interrupt a turn. */
function isHeldByHooks(hooks: HookSessionState, line: JsonRecord): boolean {
  const admission = hooks.admissions.get(line);
  return admission !== undefined && admission.verdict?.kind !== "allow";
}

/** Whether the queued `line`'s hooks, or the mode change they wait for, are still to decide it. */
function isUndecidedByHooks(hooks: HookSessionState, line: JsonRecord): boolean {
  const admission = hooks.admissions.get(line);
  return admission !== undefined && admission.verdict === undefined;
}

/** What a line sent at priority "now" does to the work running: stops it, once its hooks admit it if they must. */
function arrivalStopOf(
  hooks: HookSessionState,
  line: JsonRecord,
  isBusy: boolean,
): "now" | "when-admitted" | "none" {
  if (!isBusy) {
    return "none";
  }
  if (isHeldByHooks(hooks, line)) {
    return "when-admitted";
  }
  return "now";
}

/**
 * The text block hooks gave the model for the prompt `line`, sent once ahead of it: SessionStart's, with the first
 * prompt built after it, then the prompt's own UserPromptSubmit context. None when they gave nothing.
 */
function takeHookContextBlocks(hooks: HookSessionState, line: JsonRecord): JsonRecord[] {
  const verdict = hooks.admissions.get(line)?.verdict;
  const parts: string[] = [];
  if (hooks.pendingContext !== undefined) {
    parts.push(hooks.pendingContext);
    hooks.pendingContext = undefined;
  }
  if (verdict?.kind === "allow" && verdict.context !== undefined) {
    parts.push(verdict.context);
  }
  if (parts.length === 0) {
    return [];
  }
  return [hookContextBlockOf(parts)];
}

export { arrivalStopOf, isHeldByHooks, isUndecidedByHooks, promptVerdictOf, takeHookContextBlocks };
