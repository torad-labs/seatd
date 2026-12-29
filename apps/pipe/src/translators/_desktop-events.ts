import { wireObject } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { a, session, uuid } from "./_desktop-cases.ts";
import {
  capabilities,
  type envelopes,
  type nested,
  readDesktopOutput,
  systems,
} from "./desktop-wire.policy.ts";

const fields: JsonRecord = {
  model: "example-model",
  cwd: ".",
  capabilities: [],
  permissionMode: "default",
  session_id: session,
  parent_tool_use_id: null,
  status: "running",
  message: "offline",
  retry_delay_ms: 250,
  error: "offline",
  error_status: 429,
  commands: [],
  state: "running",
  title: "review",
  summary: "example",
  tool_use_id: "call-7",
  description: "example",
  hook_id: "hook-7",
  hook_event: "PreToolUse",
  stderr: "",
  output: "",
  exit_code: 1,
  outcome: "error",
  task_id: "task-7",
  task_type: "local_bash",
  output_file: "review.txt",
  usage: { input_tokens: 1 },
  patch: { status: "running" },
  tokens: 8,
  op: "refresh",
  component: "demo",
  sdk_host_only: true,
};
function fromFields(keys: readonly string[]): JsonRecord {
  return wireObject(keys.filter((key) => key !== "uuid").map((key) => [key, fields[key]] as const));
}
const nestedData: Record<keyof typeof nested, JsonRecord> = {
  message_start: { message: { id: "message-1", role: "assistant", type: "message", content: [] } },
  message_delta: { delta: { stop_reason: "stop_sequence" } },
  message_stop: {},
  content_block_start: { index: 0, content_block: { type: "text", text: "" } },
  content_block_stop: { index: 0 },
  content_block_delta: { index: 0, delta: { type: "text_delta", text: "A" } },
  text_delta: { text: "A" },
  thinking_delta: { thinking: "example" },
  signature_delta: { signature: "" },
  citations_delta: { citation: { type: "char_location", start_char_index: 0, end_char_index: 1 } },
  input_json_delta: { partial_json: "{}" },
  text: { text: "A" },
  thinking: { thinking: "example" },
  redacted_thinking: { data: "" },
  tool_use: { id: "call-7", name: "Read", input: { path: "review.txt" } },
  tool_result: { content: "offline", tool_use_id: "call-7", is_error: true },
  server_tool_use: { id: "server-7", name: "sample", input: {} },
  image: { source: { type: "base64", media_type: "image/png", data: "" } },
  document: { source: { type: "text", media_type: "text/plain", data: "example" } },
};
const incoming: Partial<Record<keyof typeof envelopes, JsonRecord>> = {
  command_lifecycle: { command_uuid: a, state: "queued" },
  user: { message: { role: "user", content: "A" }, isReplay: true },
  assistant: { message: { role: "assistant", content: [{ type: "text", text: "A" }] } },
  stream_event: { event: { type: "message_stop" } },
  system: { subtype: "session_state_changed", state: "running" },
  result: { is_error: true, subtype: "error_during_execution", user_message_uuid: a, result: "offline" },
  tool_progress: { tool_use_id: "call-7", tool_name: "Read", task_id: "task-7" },
  tool_use_summary: { summary: "offline", preceding_tool_use_ids: ["call-7"] },
  auth_status: { isAuthenticating: false, output: [] },
  prompt_suggestion: { suggestion: "example" },
  rate_limit_event: { rate_limit_info: { status: "rejected" } },
  keep_alive: { mark: "offline" },
  transcript_mirror: { filePath: "review.txt", entries: [] },
  active_goal: { goal: "example" },
  autocompact_state: { state: "running" },
  conversation_reset: { session_id: session },
};
function examples() {
  const cases: { group: string; name: string; frame: JsonRecord; variants: readonly string[] }[] = [];
  function add(group: string, name: string, body: JsonRecord) {
    const frame = { session_id: session, uuid: uuid(1000 + cases.length), ...body };
    const read = readDesktopOutput(JSON.stringify(frame));
    cases.push({ group, name, frame, variants: read?.variants ?? [] });
  }
  for (const [type, body] of Object.entries(incoming)) add("frames", type, { type, ...body });
  for (const [subtype, keys] of Object.entries(systems)) {
    add("system", "system/" + subtype, { type: "system", subtype, ...fromFields(keys) });
  }
  for (const name of Object.keys(capabilities))
    add("capabilities", name, { type: "system", subtype: "init", capabilities: [name] });
  for (const [type, body] of Object.entries(nestedData)) {
    const part = { type, ...body };
    if (type.startsWith("message_") || type.startsWith("content_block_"))
      add("nested", type, { type: "stream_event", event: part });
    else if (type.endsWith("_delta"))
      add("nested", type, {
        type: "stream_event",
        event: { type: "content_block_delta", index: 0, delta: part },
      });
    else
      add("nested", type, {
        type: ["tool_result", "image", "document"].includes(type) ? "user" : "assistant",
        message: {
          role: ["tool_result", "image", "document"].includes(type) ? "user" : "assistant",
          content: [part],
        },
      });
  }
  return cases;
}

export { examples };
