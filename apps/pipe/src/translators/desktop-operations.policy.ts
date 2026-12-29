import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command } from "../stream/operation.types.ts";

import { outgoing, requestIntents } from "./desktop-vocabulary.policy.ts";
import { known } from "./desktop-wire.policy.ts";

type Decode = (id: string, frame: JsonRecord) => Command;

function init(id: string, request: JsonRecord): Command {
  const refused: Command = { kind: "unmapped", name: "initialize", id, fields: request };
  if (
    Object.keys(request).some(
      (k) => !["subtype", "hooks", "settings", "additionalDirectories", "promptSuggestions"].includes(k),
    ) ||
    (request.promptSuggestions !== undefined && request.promptSuggestions !== false)
  )
    return refused;
  const settings = recordField(request, "settings");
  if (
    request.settings !== undefined &&
    (!settings || Object.keys(settings).some((k) => k !== "model" && k !== "effortLevel"))
  )
    return refused;
  const model = stringField(settings, "model"),
    effort = stringField(settings, "effortLevel");
  if (
    (settings?.model !== undefined && !model) ||
    (settings?.effortLevel !== undefined &&
      !(effort && ["none", "low", "medium", "high", "xhigh", "max"].includes(effort)))
  )
    return refused;
  const folders = arrayField(request, "additionalDirectories").filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  if (
    request.additionalDirectories !== undefined &&
    (!Array.isArray(request.additionalDirectories) || folders.length !== request.additionalDirectories.length)
  )
    return refused;
  const opening = {
    ...(folders.length > 0 && { folders }),
    ...(model && { model }),
    ...(effort && { effort }),
  };
  const hooks = recordField(request, "hooks");
  if (request.hooks !== undefined && !hooks) return refused;
  if (!hooks || Object.keys(hooks).length === 0) return { kind: "open", id, ...opening };
  const entries = arrayField(hooks, "PreToolUse"),
    entry = entries[0];
  if (Object.keys(hooks).length !== 1 || entries.length !== 1 || !isJsonRecord(entry)) return refused;
  const ids = arrayField(entry, "hookCallbackIds"),
    callback = ids[0],
    matcher = stringField(entry, "matcher") ?? "*";
  if (
    ids.length !== 1 ||
    typeof callback !== "string" ||
    !callback ||
    (entry.matcher !== undefined && typeof entry.matcher !== "string") ||
    (matcher !== "*" && !/^[A-Za-z0-9_-]+$/u.test(matcher)) ||
    Object.keys(entry).some((k) => !["matcher", "hookCallbackIds", "onFailure"].includes(k)) ||
    (entry.onFailure !== undefined && entry.onFailure !== "block")
  )
    return refused;
  return { kind: "open", id, ...opening, review: { callback, matcher } };
}

function endSession(id: string, request: JsonRecord): Command {
  const reason = stringField(request, "reason");
  if (reason !== "host_closing" || Object.keys(request).length !== 2)
    return { kind: "unmapped", name: "end_session", id, fields: request };
  return { kind: "close", id, reason };
}
function interrupt(id: string, request: JsonRecord): Command {
  if (
    request.send_now === true &&
    Object.keys(request).every((key) => ["subtype", "send_now", "message_uuid"].includes(key))
  ) {
    const target = stringField(request, "message_uuid");
    return target ? { kind: "promoteByInterrupt", id, target } : { kind: "invalid", id };
  }
  const targets = arrayField(request, "for_user_message_uuids");
  if (
    Object.keys(request).some((key) => key !== "subtype" && key !== "for_user_message_uuids") ||
    targets.length > 1
  ) {
    return { kind: "unmapped", id, name: "interrupt", fields: request };
  }
  const [target] = targets;
  if (typeof target === "string" && target.length > 0) {
    return { kind: "interrupt", id, target };
  }
  if (request.for_user_message_uuids !== undefined) {
    return { kind: "invalid", id };
  }
  return { kind: "interrupt", id };
}
function waiting(id: string, request: JsonRecord): Command {
  const previews = arrayField(request, "messages").filter(isJsonRecord);
  if (
    typeof request.waiting !== "boolean" ||
    (request.messages !== undefined &&
      (!Array.isArray(request.messages) || request.messages.length !== previews.length)) ||
    previews.some(
      (p) => !stringField(p, "uuid") || typeof p.text !== "string" || typeof p.image_count !== "number",
    )
  ) {
    return { kind: "invalid", id };
  }
  return { kind: "waiting", id, waiting: request.waiting, previews };
}
function queued(id: string, request: JsonRecord): Command {
  const target = stringField(request, "message_uuid");
  if (!target) return { kind: "invalid", id };
  if (request.subtype === "cancel_async_message") {
    const task = stringField(request, "task_id");
    return { kind: "withdraw", id, target, ...(task !== undefined && { task }) };
  }
  const { priority } = request;
  const before = request.before_message_uuid;
  if (
    (priority !== "now" && priority !== "next" && priority !== "later") ||
    (before !== null && before !== undefined && typeof before !== "string")
  ) {
    return { kind: "unmapped", name: "update_queued_message", id, fields: request };
  }
  return { kind: "queueUpdate", id, target, priority, ...(before !== undefined && { before }) };
}
const controls = new Map<keyof typeof outgoing, Decode>([
  ["set_message_waiting", waiting],
  ["update_queued_message", queued],
  ["cancel_async_message", queued],
  ["initialize", init],
  ["end_session", endSession],
  ["get_hooks_listing", (id: string): Command => ({ kind: "hooks", id })],
  ["get_binary_version", (id: string): Command => ({ kind: "version", id })],
  [
    "get_task_output",
    (id: string, request: JsonRecord): Command => ({
      kind: "taskOutput",
      id,
      target: stringField(request, "task_id") ?? "",
    }),
  ],
  ["get_settings", (id: string): Command => ({ kind: "settings", id })],
  [
    "stop_task",
    (id: string, request: JsonRecord): Command => ({
      kind: "stopTask",
      id,
      target: stringField(request, "task_id") ?? "",
    }),
  ],
  ["interrupt", interrupt],
  ["get_usage", (id: string): Command => ({ kind: "usage", id })],
  ["get_context_usage", (id: string): Command => ({ kind: "context", id })],
  ["get_status", (id: string): Command => ({ kind: "status", id })],
]);
function textParts(message: JsonRecord | undefined): string[] {
  const raw = stringField(message, "content");
  const parts: string[] = [];
  if (raw === undefined) {
    for (const block of arrayField(message, "content")) {
      if (!isJsonRecord(block) || block.type !== "text" || typeof block.text !== "string") {
        return [];
      }
      parts.push(block.text);
    }
  } else {
    parts.push(raw);
  }
  return parts;
}
function user(frame: JsonRecord, session?: string): Command {
  const id = stringField(frame, "uuid") ?? "";
  const message = recordField(frame, "message");
  const parts = textParts(message);
  if (
    id.length === 0 ||
    message?.role !== "user" ||
    (session !== undefined && frame.session_id !== undefined && frame.session_id !== session) ||
    (frame.send_now !== undefined && typeof frame.send_now !== "boolean") ||
    !parts.some((text) => text.trim()) ||
    (frame.parent_tool_use_id !== null && frame.parent_tool_use_id !== undefined)
  ) {
    return { kind: "invalid", id, isInput: true };
  }
  if (frame.quick_reply === true || (frame.send_now === true && frame.priority === "later")) {
    return { kind: "unmapped", name: "user-options", id, isInput: true };
  }
  if (frame.priority === "later" || (frame.priority === "next" && frame.send_now !== true)) {
    return { kind: "defer", id, parts, priority: frame.priority, isInput: true };
  }
  if (
    frame.priority !== undefined &&
    frame.priority !== "now" &&
    frame.priority !== "next" &&
    frame.priority !== "default"
  ) {
    return { kind: "invalid", id, isInput: true };
  }
  if (frame.send_now === true || frame.priority === "now") {
    return { kind: "steer", parts, id };
  }
  return { kind: "submit", parts, id };
}

function decision(response: JsonRecord | undefined): Command {
  const id = stringField(response, "request_id") ?? "";
  const body = recordField(response, "response");
  if (!id) return { kind: "invalid", id };
  const answer = recordField(body, "updatedInput");
  const call = stringField(body, "toolUseID");
  if (body?.toolUseID !== undefined && !call) return { kind: "invalid", id };
  const route = call === undefined ? {} : { call };
  if (response?.subtype === "success" && body && body.behavior === undefined) {
    return { kind: "hostReply", id, result: body };
  }
  if (
    response?.subtype === "success" &&
    body?.behavior === "allow" &&
    answer !== undefined &&
    body.updatedPermissions === undefined
  ) {
    return { kind: "decision", id, ...route, verdict: "answer", answer };
  }
  if (
    response?.subtype === "success" &&
    body?.behavior === "allow" &&
    body.updatedInput === undefined &&
    body.updatedPermissions === undefined
  ) {
    return { kind: "decision", id, ...route, verdict: "allow" };
  }
  if (response?.subtype === "success" && body?.behavior === "deny") {
    return { kind: "decision", id, ...route, verdict: "deny" };
  }
  return { kind: "cancel", id };
}

function desktopCommand(line: string, session?: string): Command {
  const frame = parseJsonRecordLine(line);
  const id = stringField(frame, "request_id") ?? "";
  switch (frame?.type) {
    case "user":
      return user(frame, session);
    case "update_environment_variables":
      return { kind: "unmapped", id, name: frame.type };
    case "control_response":
      return decision(recordField(frame, "response"));
    case "control_cancel_request":
      return { kind: "cancel", id };
    case "control_request": {
      const request = recordField(frame, "request");
      const name = stringField(request, "subtype");
      if (name !== undefined && name.length > 0 && id.length > 0 && request !== undefined) {
        if (!known(outgoing, name)) return { kind: "unknown", id, name };
        if ((name === "stop_task" || name === "get_task_output") && !stringField(request, "task_id"))
          return { kind: "invalid", id };
        if (
          (name === "get_task_output" &&
            (request.liveReply === true || (request.offset !== undefined && request.offset !== 0))) ||
          (name === "stop_task" && Object.keys(request).some((key) => key !== "task_id" && key !== "subtype"))
        ) {
          return { kind: "unmapped", id, name, fields: request };
        }
        return (
          controls.get(name)?.(id, request) ?? {
            kind: "boundary",
            id,
            intent: requestIntents[name],
            fields: request,
          }
        );
      }
      return { kind: "invalid", id };
    }
    default:
      return { kind: "invalid", id };
  }
}

export { desktopCommand };
