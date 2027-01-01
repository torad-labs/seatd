import { flagWriteOf } from "../acp/acp-flag-settings.policy.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command, SurfaceAct } from "../stream/operation.types.ts";
import type { OperationIntent } from "../stream/operation-intents.types.ts";
import { init } from "./desktop-init.policy.ts";
import { decision, user } from "./desktop-input.policy.ts";
import { desktopKeys } from "./desktop-keys.policy.ts";
import { outgoing } from "./desktop-requests.policy.ts";
import { requestIntents } from "./desktop-vocabulary.policy.ts";
import { known } from "./desktop-wire.policy.ts";

type Decode = (id: string, frame: JsonRecord) => Command;

function endSession(id: string, request: JsonRecord): Command {
  return { kind: "close", id, reason: stringField(request, "reason") ?? "" };
}
/** A stop is a stop whatever else is asked with it: an option that is not carried is named in the answer. */
function interrupt(id: string, request: JsonRecord): Command {
  if (request.send_now === true) {
    const target = stringField(request, "message_uuid");
    if (target !== undefined && target.length > 0) {
      return { kind: "promoteByInterrupt", id, target };
    }
    return { kind: "invalid", id };
  }
  const targets = arrayField(request, "for_user_message_uuids");
  const [target] = targets;
  if (request.for_user_message_uuids !== undefined && !(typeof target === "string" && target.length > 0)) {
    return { kind: "invalid", id };
  }
  if (targets.length > 1) {
    return { kind: "unmapped", id, name: "interrupt", fields: request };
  }
  const options = ["cancel_queued", "cancel_loop_wakeups"];
  const omitted = [
    ...Object.keys(request).filter(
      (key) => !["subtype", "send_now", "for_user_message_uuids", ...options].includes(key),
    ),
    ...options.filter((key) => request[key] !== undefined && typeof request[key] !== "boolean"),
  ];
  return {
    kind: "interrupt",
    id,
    ...(typeof target === "string" && { target }),
    ...(typeof request.cancel_queued === "boolean" && { shouldCancelQueued: request.cancel_queued }),
    ...(typeof request.cancel_loop_wakeups === "boolean" && {
      shouldCancelLoopWakeups: request.cancel_loop_wakeups,
    }),
    ...(omitted.length > 0 && { omitted }),
  };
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
    if (request.task_id !== undefined && !task?.trim()) {
      return { kind: "invalid", id };
    }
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
  return {
    kind: "stopTask",
    id,
    target,
    ...(typeof request.by_person === "boolean" && { isByPerson: request.by_person }),
  };
}
function replaceTools(id: string, request: JsonRecord): Command {
  const servers = recordField(request, "servers");
  if (!servers) {
    return { kind: "invalid", id };
  }
  for (const [name, entry] of Object.entries(servers)) {
    if (!(name.trim() && isJsonRecord(entry)) || entry.type !== "sdk") {
      return { kind: "unmapped", name: "mcp_set_servers", id, fields: request };
    }
  }
  return { kind: "replaceTools", id, names: Object.keys(servers) };
}
/** What Desktop asks of a program that draws into its window. Only these are answered: AGY draws nothing there. */
function surface(act: SurfaceAct): Decode {
  return (id: string, request: JsonRecord): Command => {
    const window = stringField(request, "client_id");
    return { kind: "surface", id, act, ...(window !== undefined && { window }) };
  };
}
function addFolder(id: string, request: JsonRecord): Command {
  const path = stringField(request, "mount_path") ?? "";
  if (path === "") {
    return { kind: "invalid", id };
  }
  return { kind: "addFolder", id, path };
}
function selectMode(id: string, request: JsonRecord): Command {
  const mode = stringField(request, "mode") ?? "";
  if (mode === "") {
    return { kind: "invalid", id };
  }
  return { kind: "selectMode", id, mode };
}
/** Desktop's effort picker. Any other setting is the agent's own to have. */
function applySettings(id: string, request: JsonRecord): Command {
  const settings = recordField(request, "settings");
  const { effort, notTaken } = flagWriteOf(settings);
  if (effort === undefined || notTaken.length > 0 || settings?.permissions !== undefined) {
    return boundary(requestIntents.apply_flag_settings, id, request);
  }
  return { kind: "selectModel", id, effort };
}
const controls = new Map<keyof typeof outgoing, Decode>([
  ["apply_flag_settings", applySettings],
  ["ui_attach", surface("attach")],
  ["ui_detach", surface("detach")],
  ["ui_panes", surface("panes")],
  ["ui_render", surface("render")],
  ["add_directory", addFolder],
  ["set_permission_mode", selectMode],
  ["set_message_waiting", waiting],
  ["update_queued_message", queued],
  ["cancel_async_message", queued],
  ["initialize", init],
  ["mcp_set_servers", replaceTools],
  [
    "set_model",
    (id: string, request: JsonRecord): Command => {
      const model = stringField(request, "model");
      return { kind: "selectModel", id, ...(model !== undefined && model !== "" && { model }) };
    },
  ],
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
function invalidModel(name: string, request: JsonRecord): boolean {
  return name === "set_model" && request.model !== undefined && !stringField(request, "model")?.trim();
}
function boundary(intent: OperationIntent, id: string, request: JsonRecord): Command {
  if (intent !== "mcp.status") {
    return { kind: "boundary", id, intent, fields: request };
  }
  const shouldIncludeConfigErrors = request[desktopKeys.withConfigErrors];
  if (shouldIncludeConfigErrors !== undefined && typeof shouldIncludeConfigErrors !== "boolean") {
    return { kind: "invalid", id };
  }
  return {
    kind: "boundary",
    id,
    intent,
    ...(shouldIncludeConfigErrors !== undefined && { shouldIncludeConfigErrors }),
  };
}

function requestCommand(name: string, id: string, request: JsonRecord): Command {
  if (invalidModel(name, request)) {
    return { kind: "invalid", id };
  }
  if (name === "set_task_model" && !stringField(request, "task_id")?.trim()) {
    return { kind: "invalid", id };
  }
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
function desktopCommand(line: string): Command {
  const frame = parseJsonRecordLine(line);
  const id = stringField(frame, "request_id") ?? "";
  switch (frame?.type) {
    case "user":
      return user(frame);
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
