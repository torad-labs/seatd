import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command } from "../stream/operation.types.ts";
import type { OperationIntent } from "../stream/operation-intents.types.ts";
import { init } from "./desktop-init.policy.ts";
import { outgoing } from "./desktop-requests.policy.ts";
import { requestIntents } from "./desktop-vocabulary.policy.ts";
import { known } from "./desktop-wire.policy.ts";

type Decode = (id: string, frame: JsonRecord) => Command;

function endSession(id: string, request: JsonRecord): Command {
  const reason = stringField(request, "reason");
  if (reason !== "host_closing" || Object.keys(request).length !== 2) {
    return { kind: "unmapped", name: "end_session", id, fields: request };
  }
  return { kind: "close", id, reason };
}
function interrupt(id: string, request: JsonRecord): Command {
  if (
    request.send_now === true &&
    Object.keys(request).every((key) => ["subtype", "send_now", "message_uuid"].includes(key))
  ) {
    const target = stringField(request, "message_uuid");
    if (target !== undefined && target.length > 0) {
      return { kind: "promoteByInterrupt", id, target };
    }
    return { kind: "invalid", id };
  }
  // The installed SDK adds these separately to a foreground interrupt.
  // These are not the UUID-based Send Now fallback or stop_task.
  if (request.cancel_loop_wakeups !== undefined || request.cancel_queued !== undefined) {
    if (Object.keys(request).some(k => !["subtype","cancel_loop_wakeups","cancel_queued"].includes(k))) {
      return { kind:"unmapped", id, name:"interrupt", fields:request };
    }
    if ([request.cancel_loop_wakeups, request.cancel_queued].some(v => v !== undefined && typeof v !== "boolean")) {
      return {kind:"invalid",id};
    }
    return {kind:"interrupt",id,
      ...(typeof request.cancel_queued==="boolean" && {cancelQueued:request.cancel_queued}),
      ...(typeof request.cancel_loop_wakeups==="boolean" && {cancelLoopWakeups:request.cancel_loop_wakeups})};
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
      (p) =>
        (stringField(p, "uuid")?.length ?? 0) === 0 ||
        typeof p.text !== "string" ||
        typeof p.image_count !== "number" ||
        !Number.isSafeInteger(p.image_count) ||
        p.image_count < 0,
    )
  ) {
    return { kind: "invalid", id };
  }
  return { kind: "waiting", id, isWaiting: request.waiting, previews };
}
function queued(id: string, request: JsonRecord): Command {
  const target = stringField(request, "message_uuid");
  if (target === undefined || target.length === 0) {
    return { kind: "invalid", id };
  }
  if (request.subtype === "cancel_async_message") {
    const task = stringField(request, "task_id");
    if (request.task_id !== undefined && !task?.trim()) return { kind: "invalid", id };
    if (Object.keys(request).some(k => !["subtype","task_id","message_uuid"].includes(k))) {
      return { kind: "unmapped", name:"cancel_async_message", id, fields:request };
    }
    return { kind: "withdraw", id, target, ...(task !== undefined && { task }) };
  }
  const { priority } = request;
  const before = request.before_message_uuid;
  if (
    Object.keys(request).some(key=>!["subtype","message_uuid","priority","before_message_uuid"].includes(key)) ||
    (priority !== "now" && priority !== "next" && priority !== "later") ||
    (before !== null && before !== undefined && typeof before !== "string")
  ) {
    return { kind: "unmapped", name: "update_queued_message", id, fields: request };
  }
  return { kind: "queueUpdate", id, target, priority, ...(before !== undefined && { before }) };
}
/** A person flag identifies the issuer, never the authority or the scope. */
function stopTask(id: string, request: JsonRecord): Command {
  const target = stringField(request, "task_id");
  if (
    target === undefined ||
    target.trim().length === 0 ||
    (request.by_person !== undefined && typeof request.by_person !== "boolean")
  ) {
    return { kind: "invalid", id };
  }
  if (Object.keys(request).some((key) => !["task_id", "subtype", "by_person"].includes(key))) {
    return { kind: "unmapped", name: "stop_task", id, fields: request };
  }
  return {
    kind: "stopTask",
    id,
    target,
    ...(typeof request.by_person === "boolean" && { isByPerson: request.by_person }),
  };
}
function replaceTools(id:string,request:JsonRecord):Command{
 const servers=recordField(request,"servers");
 if(!servers || Object.keys(request).some(key=>!["subtype","servers","connect_in_background"].includes(key)) ||
 (request.connect_in_background!==undefined && typeof request.connect_in_background!=="boolean"))return {kind:"invalid",id};
 for(const [name,entry] of Object.entries(servers)){
   if(!name.trim() || !isJsonRecord(entry) || entry.type!=="sdk" || entry.name!==name ||
    Object.keys(entry).some(key=>key!=="type" && key!=="name"))return {kind:"unmapped",name:"mcp_set_servers",id,fields:request};
 }
 return {kind:"replaceTools",id,names:Object.keys(servers)};
}
const controls = new Map<keyof typeof outgoing, Decode>([
  ["set_message_waiting", waiting],
  ["update_queued_message", queued],
  ["cancel_async_message", queued],
  ["initialize", init],
  ["mcp_set_servers",replaceTools],
  ["set_model",(id, request):Command => {
    const model=stringField(request,"model");
    return {kind:"selectModel",id,...(model && {model})};
  }],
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
  ["stop_task", stopTask],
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
  const origin=recordField(frame,"origin");
  const command=userPriority(frame,id,parts);
  if(origin?.kind==="peer" || origin?.kind==="auto-continuation"){
    // A directed notice is never a fragment of a person's Send Now batch.
    if(origin.kind==="peer" && !stringField(origin,"from")?.trim())return {kind:"invalid",id,isInput:true};
    // Desktop marks a directed message next when the receiving window is busy.
    // Preserve that origin so a peer can never complete a person's held batch.
    if (origin.kind==="peer" && command.kind==="defer" && command.priority==="next") {
      return {...command,origin:"peer"};
    }
    if(command.kind!=="submit")return {kind:"unmapped",name:"directed-priority",id,isInput:true};
    return {...command,origin:origin.kind};
  }
  return command;
}
function userPriority(frame: JsonRecord, id: string, parts: string[]): Command {
  if (
    (frame.quick_reply !== undefined && typeof frame.quick_reply !== "boolean") ||
    frame.quick_reply === true ||
    (frame.send_now === true && frame.priority === "later")
  ) {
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
  if (!id) {
    return { kind: "invalid", id, isReply: true };
  }
  const answer = recordField(body, "updatedInput");
  const call = stringField(body, "toolUseID");
  if (body?.toolUseID !== undefined && (call?.length ?? 0) === 0) {
    return { kind: "invalid", id, isReply: true };
  }
  const route = { ...(call !== undefined && { call }) };
  if (response?.subtype === "success" && body && body.behavior === undefined) {
    return { kind: "hostReply", id, result: body };
  }
  if(response?.subtype==="error")return {kind:"cancel",id,error:true};
  if(response?.subtype!=="success" || !body)return {kind:"invalid",id,isReply:true};
  if(body.behavior==="deny")return {kind:"decision",id,...route,verdict:"deny"};
  const changes=body.updatedPermissions;
  if(body.behavior!=="allow" || (body.updatedInput!==undefined && !answer) ||
      (changes!==undefined && (!Array.isArray(changes)||!changes.every(isJsonRecord)))){
    return {kind:"invalid",id,isReply:true};
  }
  const edits=changes===undefined?{}:{updatedPermissions:changes};
  return answer ? {kind:"decision",id,...route,...edits,verdict:"answer",answer} :
    {kind:"decision",id,...route,...edits,verdict:"allow"};
}

function boundary(intent: OperationIntent, id: string, request: JsonRecord): Command {
  if (intent !== "mcp.status") {
    return { kind: "boundary", id, intent, fields: request };
  }
  const shouldIncludeConfigErrors = request.with_config_errors;
  if (
    Object.keys(request).some((key) => key !== "subtype" && key !== "with_config_errors") ||
    (shouldIncludeConfigErrors !== undefined && typeof shouldIncludeConfigErrors !== "boolean")
  ) {
    return { kind: "invalid", id };
  }
  return { kind: "boundary", id, intent, ...(shouldIncludeConfigErrors !== undefined && { shouldIncludeConfigErrors }) };
}

function requestCommand(name: string, id: string, request: JsonRecord): Command {
  if (name === "set_model" && ((request.model!==undefined && !stringField(request,"model")?.trim()) ||
      Object.keys(request).some(key=>key!=="subtype" && key!=="model")))return {kind:"invalid",id};
  if (name==="set_task_model" && !stringField(request,"task_id")?.trim())return {kind:"invalid",id};
  if (!known(outgoing, name)) {
    return { kind: "unknown", id, name };
  }
  if (
    (name === "stop_task" || name === "get_task_output") &&
    (stringField(request, "task_id")?.length ?? 0) === 0
  ) {
    return { kind: "invalid", id };
  }
  if (
    name === "get_task_output" &&
    (request.liveReply === true || (request.offset !== undefined && request.offset !== 0))
  ) {
    return { kind: "unmapped", id, name, fields: request };
  }
  return controls.get(name)?.(id, request) ?? boundary(requestIntents[name], id, request);
}
function control(frame: JsonRecord, id: string): Command {
  const request = recordField(frame, "request");
  const name = stringField(request, "subtype");
  if (name !== undefined && name.length > 0 && id.length > 0 && request !== undefined) {
    return requestCommand(name, id, request);
  }
  return { kind: "invalid", id };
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
      return control(frame, id);
    }
    default:
      return { kind: "invalid", id };
  }
}

export { desktopCommand };
