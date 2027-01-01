import type { JsonRecord } from "./acp.types.ts";

import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { QueuedRequest, ServedOn } from "./acp-request-decisions.policy.ts";

/*
 * What an adapter asks of a session, as the line that asks the session for it. The adapter names no Desktop frame,
 * and the session is asked exactly as Desktop asks it, so each request keeps the one way it is served.
 */

/** Input blocks the session knows how to render for its agent. Only the session knows whether it takes images. */
function inputBlocksOf(blocks: readonly unknown[]): JsonRecord[] {
  return blocks.filter(isJsonRecord).flatMap((block): JsonRecord[] => {
    if (block.type === "text") {
      return [{ type: "text", text: stringField(block, "text") ?? "" }];
    }
    if (block.type !== "image" && block.type !== "document") {
      return [];
    }
    const source = recordField(block, "source");
    return [
      {
        type: block.type,
        title: stringField(block, "title"),
        source: wireObject([
          ["type", stringField(source, "type")],
          ["media_type", stringField(source, "media_type")],
          ["data", stringField(source, "data")],
          ["url", stringField(source, "url")],
        ]),
      },
    ];
  });
}

/**
 * A queued message keeps its place and who wrote it, notably when a question is open. `wakeupSource`
 * is among them because a schedule's own wake-up carries only that and `isMeta`, with no `origin`.
 */
const INPUT_FLAGS = [
  "priority",
  "origin",
  "seatdInbox",
  "isSynthetic",
  "isMeta",
  "wakeupSource",
  "text_not_typed",
  "initiator",
] as const;

/**
 * Session operations with an answer of their own. Each is a named action: no arbitrary request, approval, stop or
 * private launcher drain can travel this way. Both ends use this list. The session's own handlers decide the whole
 * request, including extra fields they must refuse (notably settings and queued message updates).
 */
type SessionRequest = Exclude<
  QueuedRequest | ServedOn<"at-once">,
  "interrupt" | "stop_task" | "set_model" | "set_permission_mode"
>;
const SERVERS = ["mcpServers", "servers", "sdkMcpServers", "sdkMcpServerManifests"];
const REQUEST_FIELDS: ReadonlyMap<SessionRequest, readonly string[]> = new Map<
  SessionRequest,
  readonly string[]
>([
  ["initialize", [...SERVERS, "hooks", "systemPrompt", "appendSystemPrompt"]],
  ["rename_session", ["title"]],
  ["get_settings", []],
  ["list_permission_rules", []],
  ["get_hooks_listing", []],
  ["get_usage", []],
  ["get_context_usage", ["detail"]],
  ["mcp_status", []],
  ["mcp_read_resource", ["serverName", "uri"]],
  ["mcp_set_servers", SERVERS],
  ["mcp_reconnect", ["serverName"]],
  ["mcp_toggle", ["serverName", "enabled"]],
  ["add_directory", ["mount_path"]],
  ["set_cwd", ["path", "trust_accepted", "trusted_directory"]],
  ["apply_flag_settings", ["settings"]],
  ["get_binary_version", []],
  ["background_tasks", ["tool_use_id"]],
  ["reload_skills", []],
  ["get_task_output", ["task_id"]],
  ["get_skills_dialog", []],
  ["get_memory_dialog", []],
  ["export_conversation", []],
  ["side_question", ["question", "history", "by"]],
  ["generate_session_title", ["description", "persist"]],
  ["rewind_files", []],
  ["host_sleep_notice", []],
  ["set_message_waiting", ["waiting"]],
  ["cancel_async_message", ["message_uuid"]],
  ["update_queued_message", ["message_uuid", "priority"]],
]);
const SESSION_REQUESTS: readonly SessionRequest[] = [...REQUEST_FIELDS.keys()];

function isSessionRequest(name: string): name is SessionRequest {
  return SESSION_REQUESTS.some((entry) => entry === name);
}

function requestFieldsOf(name: SessionRequest, request: JsonRecord): JsonRecord {
  if (name === "update_queued_message") {
    // The session refuses an update with any other key. Never turn an unsupported change into Send now.
    const { subtype: _, ...change } = request;
    return change;
  }
  return wireObject((REQUEST_FIELDS.get(name) ?? []).map((key) => [key, request[key]] as const));
}

export type { SessionRequest };
export { INPUT_FLAGS, inputBlocksOf, isSessionRequest, requestFieldsOf, SESSION_REQUESTS };
