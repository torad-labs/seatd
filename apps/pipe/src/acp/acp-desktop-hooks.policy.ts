import type { JsonRecord } from "./acp.types.ts";
import { nonEmpty } from "./acp-card-decision.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import {
  arrayField,
  isJsonRecord,
  numberField,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";

/*
 * The PreToolUse hooks Desktop registers in its `initialize` and answers itself (`hook_callback`). Claude Code runs them
 * before every tool call, and Desktop counts on it for the tools it serves: its hook is where it refuses a call, asks
 * for a card, or notes that the call may go ahead (the folder a `start_session` names, for one), under the call's
 * tool-use id. A call that never went through them is refused by Desktop's own server.
 */

interface HookTerms {
  /** Desktop says a call this hook could not answer for must not run. */
  readonly isBlockedOnFailure: boolean;
  /** How long Desktop gives the hook to answer, in seconds; none when it names no limit. */
  readonly timeout: number | undefined;
}

interface DesktopHook extends HookTerms {
  takes(tool: string): boolean;
  readonly callbackIds: readonly string[];
}

interface HookCallback extends HookTerms {
  readonly id: string;
}

/** What Desktop's hooks decided of one call, and the input they gave it in place of the caller's. */
interface HookVerdict {
  readonly decision: "none" | "allow" | "ask" | "deny";
  readonly reason: string | undefined;
  readonly input: JsonRecord | undefined;
}

const NO_VERDICT: HookVerdict = { decision: "none", reason: undefined, input: undefined };
/** The strictest answer among a call's hooks decides it. */
const STRICTNESS: readonly HookVerdict["decision"][] = ["none", "allow", "ask", "deny"];

/** What a call is told when the check of it ended first: its turn was stopped, or its `agy` or session is gone. */
const CHECK_ENDED = "The turn ended before Desktop had checked this call, so it was not run.";
/** The `subtype` of the answer a check ended here gets; Desktop never sends it. */
const ENDED = "ended";

/** A plain list of names (`A|B`, `A, B`), which Claude Code compares whole; anything else is a pattern. */
const NAME_LIST = /^[\w|, -]*$/u;
const NAME_BREAK = /[|,]/u;

/** Reads a matcher as Claude Code does. */
function takerOf(matcher: string): DesktopHook["takes"] {
  if (matcher === "" || matcher === "*") {
    return () => true;
  }
  if (NAME_LIST.test(matcher)) {
    const names = new Set(matcher.split(NAME_BREAK).map((name) => name.trim()));
    return (tool: string): boolean => names.has(tool);
  }
  const pattern = new RegExp(matcher, "u");
  return (tool: string): boolean => pattern.test(tool);
}

function hookOf(entry: JsonRecord): DesktopHook {
  return {
    takes: takerOf(stringField(entry, "matcher") ?? ""),
    callbackIds: arrayField(entry, "hookCallbackIds").filter((id) => typeof id === "string"),
    isBlockedOnFailure: entry.onFailure === "block",
    timeout: numberField(entry, "timeout"),
  };
}

/** The PreToolUse hooks of Desktop's `initialize` request. One whose matcher is no pattern takes no call, as in Claude Code. */
function preToolHooksOf(request: JsonRecord, log: (line: string) => void): readonly DesktopHook[] {
  return arrayField(recordField(request, "hooks"), "PreToolUse")
    .filter(isJsonRecord)
    .flatMap((entry) => {
      try {
        return [hookOf(entry)];
      } catch (error: unknown) {
        log(
          `seatd-pipe: a hook of Desktop's was left out, its matcher cannot be read: ${describeError(error)}`,
        );
        return [];
      }
    });
}

/** The callbacks that take a call of the tool `name`, in the order Desktop registered them. */
function callbacksFor(hooks: readonly DesktopHook[], name: string): readonly HookCallback[] {
  return hooks
    .filter((hook) => hook.takes(name))
    .flatMap(({ callbackIds, isBlockedOnFailure, timeout }) =>
      callbackIds.map((id) => ({ id, isBlockedOnFailure, timeout })),
    );
}

function decisionOf(value: unknown): HookVerdict["decision"] {
  if (value === "allow" || value === "ask" || value === "deny") {
    return value;
  }
  return "none";
}

/** Desktop's `control_response` to one callback, or what stands for it when the check ended first, which allows nothing. */
function verdictOfAnswer(response: JsonRecord, isBlockedOnFailure: boolean): HookVerdict {
  if (response.subtype === ENDED) {
    return { decision: "deny", reason: CHECK_ENDED, input: undefined };
  }
  if (response.subtype !== "success") {
    const failure = stringField(response, "error") ?? "Desktop's check of this call failed.";
    if (isBlockedOnFailure) {
      return { decision: "deny", reason: failure, input: undefined };
    }
    return NO_VERDICT;
  }
  const answer = recordField(response, "response");
  if (answer?.decision === "block") {
    return { decision: "deny", reason: nonEmpty(stringField(answer, "reason")), input: undefined };
  }
  const output = recordField(answer, "hookSpecificOutput");
  return {
    decision: decisionOf(output?.permissionDecision),
    reason: nonEmpty(stringField(output, "permissionDecisionReason")),
    input: recordField(output, "updatedInput"),
  };
}

/** One verdict from every callback's: the strictest decision with its reason, and the last input given. */
function combinedVerdict(verdicts: readonly HookVerdict[]): HookVerdict {
  let strictest = NO_VERDICT;
  let input: JsonRecord | undefined;
  for (const verdict of verdicts) {
    if (STRICTNESS.indexOf(verdict.decision) > STRICTNESS.indexOf(strictest.decision)) {
      strictest = verdict;
    }
    input = verdict.input ?? input;
  }
  return { ...strictest, input };
}

function hookCallbackRequest(
  requestId: string,
  call: { readonly callbackId: string; readonly toolUseId: string; readonly input: JsonRecord },
): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", requestId],
    [
      "request",
      wireObject([
        ["subtype", "hook_callback"],
        ["callback_id", call.callbackId],
        ["input", call.input],
        ["tool_use_id", call.toolUseId],
      ]),
    ],
  ]);
}

export type { DesktopHook, HookCallback, HookVerdict };
export {
  callbacksFor,
  combinedVerdict,
  ENDED,
  hookCallbackRequest,
  NO_VERDICT,
  preToolHooksOf,
  verdictOfAnswer,
};
