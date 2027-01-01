import type { JsonRecord } from "./acp.types.ts";

import { wireObject } from "./acp-json.policy.ts";

/*
 * The PreToolUse hooks Desktop registers in its `initialize` and answers itself (`hook_callback`). Claude Code runs them
 * before every tool call, and Desktop counts on it for the tools it serves: its hook is where it refuses a call, asks
 * for a card, or notes that the call may go ahead (the folder a `start_session` names, for one), under the call's
 * tool-use id. A call that never went through them is refused by Desktop's own server.
 */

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

export { hookCallbackRequest };
