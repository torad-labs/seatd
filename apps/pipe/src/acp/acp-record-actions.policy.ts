import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { drawnCallOf } from "./acp-interaction-calls.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import type { QueuedRequest, ServedOn } from "./acp-request-decisions.policy.ts";

/*
 * What an adapter asks of a session, as the line that asks the session for it. The adapter names no Desktop frame,
 * and the session is asked exactly as Desktop asks it, so each request keeps the one way it is served.
 */

interface RecordAction {
  readonly id: string;
  readonly name: string;
  readonly payload: JsonRecord;
}

/** The session's line for an action, and whether the session answers it by the action's id. */
interface AskedLine {
  readonly line: JsonRecord;
  readonly isAnswered: boolean;
}

function requestOf(id: string, request: readonly (readonly [string, JsonValue | undefined])[]): AskedLine {
  const line = wireObject([
    ["type", "control_request"],
    ["request_id", id],
    ["request", wireObject(request)],
  ]);
  return { line, isAnswered: true };
}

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
function messageOf(id: string, payload: JsonRecord): AskedLine | undefined {
  let content: JsonValue | undefined = stringField(payload, "text");
  if (Array.isArray(payload.blocks)) {
    content = inputBlocksOf(payload.blocks);
  }
  if (content === undefined) {
    return undefined;
  }
  const line = wireObject([
    ["type", "user"],
    ["uuid", id],
    ["message", { role: "user", content }],
    ["parent_tool_use_id", null],
    ...INPUT_FLAGS.map((key) => [key, payload[key]] as const),
  ]);
  return { line, isAnswered: false };
}

/** An answer to a card names the card, its call by the id the card has it under, and exactly what the card showed. */
function cardAnswerOf(payload: JsonRecord, decided: JsonRecord): AskedLine | undefined {
  const prompt = stringField(payload, "prompt");
  const call = stringField(payload, "call");
  if (prompt === undefined || call === undefined) {
    return undefined;
  }
  const response = wireObject([
    ["subtype", "success"],
    ["request_id", prompt],
    ["response", { ...wireObject([["toolUseID", drawnCallOf(call)]]), ...decided }],
  ]);
  return { line: { type: "control_response", response }, isAnswered: false };
}

function permissionOf(payload: JsonRecord): AskedLine | undefined {
  const input = recordField(payload, "input");
  if (payload.decision === "allow" && input !== undefined) {
    return cardAnswerOf(payload, { behavior: "allow", updatedInput: input });
  }
  if (payload.decision === "deny") {
    const refusal = recordField(payload, "refusal");
    if (refusal !== undefined) {
      return cardAnswerOf(payload, {
        behavior: "deny",
        refusalKind: stringField(refusal, "kind"),
        mismatch: stringField(refusal, "what"),
        message: stringField(refusal, "reason"),
      });
    }
    return cardAnswerOf(payload, { behavior: "deny", message: "Permission denied" });
  }
  return undefined;
}

function questionOf(payload: JsonRecord): AskedLine | undefined {
  const input = recordField(payload, "input");
  const answers = recordField(payload, "answers");
  if (input === undefined || answers === undefined) {
    return undefined;
  }
  if (payload.decision === "deny") {
    return cardAnswerOf(payload, { behavior: "deny" });
  }
  const annotations = recordField(payload, "annotations");
  const response = stringField(payload, "response");
  return cardAnswerOf(payload, {
    behavior: "allow",
    updatedInput: { ...input, answers, annotations, response },
  });
}

function settingOf({ id, name, payload }: RecordAction): AskedLine | undefined {
  const value = stringField(payload, "value");
  if (value === undefined && name !== "set_model") {
    return undefined;
  }
  switch (name) {
    case "set_model":
      return requestOf(id, [
        ["subtype", "set_model"],
        ["model", value],
      ]);
    case "set_effort":
      return requestOf(id, [
        ["subtype", "apply_flag_settings"],
        ["settings", { effortLevel: value }],
      ]);
    case "set_mode":
      return requestOf(id, [
        ["subtype", "set_permission_mode"],
        ["mode", value],
      ]);
    default:
      return undefined;
  }
}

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

/** The line that asks the session for `action`; none for one no session serves or that lacks what it needs. */
function askedLineOf(action: RecordAction): AskedLine | undefined {
  const { id, name, payload } = action;
  if (isSessionRequest(name)) {
    return requestOf(id, [...Object.entries(requestFieldsOf(name, payload)), ["subtype", name]]);
  }
  switch (name) {
    case "input":
      return messageOf(id, payload);
    case "interrupt":
      return requestOf(id, [["subtype", "interrupt"]]);
    case "stop_task":
      return requestOf(id, [
        ["subtype", "stop_task"],
        ["task_id", stringField(payload, "task")],
      ]);
    case "permission":
      return permissionOf(payload);
    case "question":
      return questionOf(payload);
    default:
      return settingOf(action);
  }
}

/** The action a line holds, if it holds one. */
function recordActionOf(line: JsonRecord): RecordAction | undefined {
  const id = stringField(line, "action");
  const name = stringField(line, "name");
  if (id === undefined || id.length === 0 || name === undefined) {
    return undefined;
  }
  return { id, name, payload: recordField(line, "payload") ?? {} };
}

export type { SessionRequest };
export {
  askedLineOf,
  INPUT_FLAGS,
  inputBlocksOf,
  isSessionRequest,
  recordActionOf,
  requestFieldsOf,
  SESSION_REQUESTS,
};
