import { expect, test } from "bun:test";
import { isAgentWorkFrame } from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { UNREAD_NOTICE } from "./acp-wakeup.service.ts";

/*
 * Focused classification tests for `isAgentWorkFrame`: agent-originated work frames (including plan/notice
 * `system/informational`, `tool_progress`, `tool_use_summary`, and agent-work `control_request` subtypes) count as
 * work; translator-originated frames (token refreshes, hook/UI control requests, disconnect warnings, unread notices,
 * session state, echoes, results) do not.
 */

function controlRequest(id: string, subtype: string): JsonRecord {
  return wireObject([
    ["type", "control_request"],
    ["request_id", id],
    ["request", { subtype }],
  ]);
}

const WORK_FRAME_CASES: readonly (readonly [label: string, line: JsonRecord, isWork: boolean])[] = [
  ["assistant message", { type: "assistant", message: { role: "assistant", content: [] } }, true],
  ["stream_event", { type: "stream_event", event: { type: "content_block_delta" } }, true],
  [
    "tool_progress",
    wireObject([
      ["type", "tool_progress"],
      ["tool_name", "Bash"],
    ]),
    true,
  ],
  ["tool_use_summary", { type: "tool_use_summary", summary: "Ran tests" }, true],
  ["user tool_result", { type: "user", message: { role: "user", content: [{ type: "tool_result" }] } }, true],
  [
    "system task_started",
    wireObject([
      ["type", "system"],
      ["subtype", "task_started"],
      ["task_id", "t-1"],
    ]),
    true,
  ],
  [
    "agent plan system/informational notice",
    { type: "system", subtype: "informational", level: "notice", content: "[in_progress] Check tests" },
    true,
  ],
  ["control_request can_use_tool", controlRequest("c-1", "can_use_tool"), true],
  ["control_request elicitation", controlRequest("c-2", "elicitation"), true],
  ["control_request request_user_dialog", controlRequest("c-3", "request_user_dialog"), true],
  ["control_request mcp_message", controlRequest("c-4", "mcp_message"), true],
  ["translator control_request oauth_token_refresh", controlRequest("c-5", "oauth_token_refresh"), false],
  [
    "translator control_request host_auth_token_refresh",
    controlRequest("c-6", "host_auth_token_refresh"),
    false,
  ],
  ["translator control_request hook_callback", controlRequest("c-7", "hook_callback"), false],
  ["translator control_request ui_copy", controlRequest("c-8", "ui_copy"), false],
  [
    "translator disconnect system/informational warning",
    {
      type: "system",
      subtype: "informational",
      level: "warning",
      content: "The connection to the agent closed unexpectedly.",
    },
    false,
  ],
  [
    "translator wakeup UNREAD_NOTICE system/informational",
    { type: "system", subtype: "informational", level: "notice", content: UNREAD_NOTICE },
    false,
  ],
  ["system session_state_changed", { type: "system", subtype: "session_state_changed" }, false],
  ["user echo", { type: "user", isReplay: true, message: { role: "user", content: "hi" } }, false],
  ["control_response", { type: "control_response", response: { subtype: "success" } }, false],
  [
    "result",
    wireObject([
      ["type", "result"],
      ["is_error", false],
    ]),
    false,
  ],
  ["keep_alive", { type: "keep_alive" }, false],
];

test.each(WORK_FRAME_CASES.map(([label, line, isWork]) => [label, line, isWork] as const))(
  "classifies %s as agent work or not",
  (_label, line, isWork) => {
    expect(isAgentWorkFrame(line)).toBe(isWork);
  },
);
