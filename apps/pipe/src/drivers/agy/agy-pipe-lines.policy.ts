import { numberField, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";

import type { AgyCall, AgyHookEvent, AgyHookRun } from "./agy-pipe.types.ts";

/*
 * `agy`'s own pipe, one JSON object a line both ways (agy 1.6.2): the arguments that open it, what is written to it
 * and what each line it writes says. A conversation goes on in a later process through `--conversation`.
 */

const HOOK_EVENTS: ReadonlySet<string> = new Set(["PreToolUse", "PreInvocation", "Stop"]);

function isHookEvent(name: string | undefined): name is AgyHookEvent {
  return name !== undefined && HOOK_EVENTS.has(name);
}

function callOf(payload: JsonRecord): AgyCall | undefined {
  const call = recordField(payload, "toolCall");
  const id = stringField(call, "id");
  const name = stringField(call, "name");
  if (id === undefined || name === undefined) {
    return undefined;
  }
  return { id, name, input: recordField(call, "args") ?? {} };
}

/** What a hook was run for; nothing for an event the session has no part in. */
function stopCause(payload: JsonRecord): NonNullable<AgyHookRun["termination"]> {
  const reason = stringField(payload, "terminationReason")
    ?.toUpperCase()
    .replace("EXECUTOR_TERMINATION_REASON_", "");
  if (payload.continuationActive === true) {
    return "continuing";
  }
  if (typeof payload.error === "string" && payload.error.length > 0) {
    return "failed";
  }
  switch (reason) {
    case "TERMINAL_CUSTOM_HOOK":
      return "custom_hook";
    case "USER_CANCELED":
      return "cancelled";
    case "NO_TOOL_CALL":
      return "natural";
    case undefined:
    case "":
      return "absent";
    default:
      return "other";
  }
}

function hookRunOf(
  hook: Pick<AgyHookRun, "answer" | "gone"> & { readonly payload: JsonRecord },
): AgyHookRun | undefined {
  const { payload, answer, gone } = hook;
  const event = stringField(payload, "hookEventName");
  const conversation = stringField(payload, "conversationId");
  if (!isHookEvent(event) || conversation === undefined) {
    return undefined;
  }
  const failure = stringField(payload, "error") ?? "";
  return {
    event,
    conversation,
    root: stringField(payload, "rootConversationId") ?? conversation,
    process: stringField(payload, "agyProcess"),
    call: callOf(payload),
    step: numberField(payload, "stepIdx"),
    isIdle: payload.fullyIdle === true,
    ...(event === "Stop" && { termination: stopCause(payload) }),
    ...(event === "Stop" && failure !== "" && { failure }),
    gone,
    answer,
  };
}

export { hookRunOf };
