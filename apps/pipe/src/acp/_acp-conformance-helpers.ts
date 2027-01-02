import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

/*
 * Shared scripted `agy` responder and Desktop wire helpers.
 */

/** A server `agy` has of its own, which a session given it can be asked to reconnect. */
const OWN_SERVER: OwnMcpServer = { name: "qown", transport: "http", isDisabled: false };

interface RequestNames {
  readonly model?: string;
  readonly taskId?: string;
  /** The server of Desktop's own the session has, if any. */
  readonly sdkServer?: string;
}

/** What a request of each subtype carries besides it; a subtype not here carries nothing. */
function requestFieldsBySubtype(names: RequestNames): ReadonlyMap<string, JsonRecord> {
  const serverName = names.sdkServer ?? OWN_SERVER.name;
  const servers = [names.sdkServer ?? []].flat().map((name) => [name, { type: "sdk", name }]);
  return new Map<string, JsonRecord>([
    ["set_model", { model: names.model ?? "claude-antigravity--gem-4-argon" }],
    ["set_permission_mode", { mode: "acceptEdits" }],
    ["cancel_async_message", wireObject([["message_uuid", "msg-none"]])],
    ["stop_task", wireObject([["task_id", names.taskId ?? "task-live-1"]])],
    ["get_task_output", wireObject([["task_id", names.taskId ?? "task-live-1"]])],
    [
      "update_queued_message",
      wireObject([
        ["message_uuid", "msg-none"],
        ["priority", "now"],
      ]),
    ],
    ["background_tasks", wireObject([["tool_use_id", "toolu-none"]])],
    ["set_message_waiting", { waiting: true }],
    ["rename_session", { title: "Conformance Check" }],
    ["rewind_conversation", wireObject([["target_message_uuid", "msg-none"]])],
    ["side_question", { question: "What runs now?" }],
    ["generate_session_title", { description: "Check the wire" }],
    ["mcp_set_servers", { servers: Object.fromEntries(servers) }],
    ["mcp_reconnect", { serverName }],
    ["mcp_toggle", { serverName, enabled: true }],
    ["add_directory", wireObject([["mount_path", "/workspace/added"]])],
    ["set_cwd", { path: "/workspace/other" }],
    // As Desktop pushes an effort: with the session's Ultracode setting beside it.
    ["apply_flag_settings", { settings: { effortLevel: "high", ultracode: false } }],
  ]);
}

function requestBodyForSubtype(subtype: string, names: RequestNames = {}): JsonRecord {
  return { subtype, ...requestFieldsBySubtype(names).get(subtype) };
}

export { OWN_SERVER, requestBodyForSubtype };
