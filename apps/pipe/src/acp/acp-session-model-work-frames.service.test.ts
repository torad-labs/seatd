import { expect, test } from "bun:test";
import { isAgentWorkFrame, type Trace } from "./_acp-model-trace.ts";
import { result } from "./_acp-model-trace-lines.ts";
import { giveBackViolations } from "./_acp-session-give-back-checks.ts";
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

const WORK_FRAME_CASES: readonly (readonly [
  label: string,
  line: JsonRecord,
  isWork: boolean,
  origin?: string,
])[] = [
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
    "plan",
  ],
  [
    "agent general system/informational notice",
    { type: "system", subtype: "informational", level: "notice", content: "The agent has a notice." },
    true,
    "notice",
  ],
  [
    "settings current_mode_update system/informational notice",
    { type: "system", subtype: "informational", level: "notice", content: "Agent mode: plan" },
    false,
    "current_mode_update",
  ],
  [
    "settings config_option_update system/informational notice",
    { type: "system", subtype: "informational", level: "notice", content: "model: gemini-4-argon" },
    false,
    "config_option_update",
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

test.each(WORK_FRAME_CASES.map(([label, line, isWork, origin]) => [label, line, isWork, origin] as const))(
  "classifies %s as agent work or not",
  (_label, line, isWork, origin) => {
    expect(isAgentWorkFrame(line, origin)).toBe(isWork);
  },
);

test("a post-settlement own read in an unrelated turn does not excuse a third give of a spent message", () => {
  const trace: Trace = [
    { kind: "user", uuid: "user-1" },
    { kind: "user", uuid: "user-2" },
    { kind: "prompt", launch: 0, prompt: 1, message: "user-1" },
    { kind: "read", launch: 0, prompt: 1, isCut: false },
    { kind: "prompt", launch: 0, prompt: 2, message: "user-2" },
    { kind: "prompt_end", prompt: 1, ending: "cancelled" },
    { kind: "prompt_end", prompt: 2, ending: "cancelled" },
    result("user-1"),
    { kind: "prompt", launch: 0, prompt: 3, message: "user-2" },
    { kind: "prompt_end", prompt: 3, ending: "cancelled" },
    result("user-2"),
    { kind: "user", uuid: "user-3" },
    { kind: "prompt", launch: 0, prompt: 4, message: "user-3" },
    { kind: "read", launch: 0, prompt: 4, isCut: false },
    { kind: "prompt_end", prompt: 4, ending: "done" },
    result("user-3"),
    { kind: "prompt", launch: 0, prompt: 5, message: "user-2" },
    { kind: "prompt_end", prompt: 5, ending: "done" },
    result("user-2"),
    { kind: "settled", failure: undefined },
  ];
  expect(giveBackViolations(trace)).toEqual([
    {
      invariant: "a message is given again only on new evidence, never to an agy that let it go unread twice",
      subject: "a message given a third time to the agy that let it go unread twice",
      about: "user-2",
    },
  ]);
});
