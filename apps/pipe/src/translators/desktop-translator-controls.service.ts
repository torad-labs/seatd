import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import {
  brokenLineReplyOf,
  UNSUPPORTED_CODE,
  unservedReplyOf,
  unsupportedReplyOf,
} from "../acp/acp-desktop-commands.policy.ts";
import { flagWriteOf } from "../acp/acp-flag-settings.policy.ts";
import { isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { isSessionRequest, requestFieldsOf } from "../acp/acp-record-actions.policy.ts";
import { isQueued, isServedOn, requestNameOf } from "../acp/acp-request-decisions.policy.ts";
import { stopReplyOf } from "../acp/acp-session-stop.policy.ts";
import { ownNameOf } from "./desktop-task-row-call.policy.ts";
import { systemInitFrame } from "./desktop-translator.policy.ts";
import type { DesktopHost, DesktopSetting } from "./desktop-translator.types.ts";
import {
  contextUsageReplyFrame,
  controlErrorFrame,
  controlOkFrame,
  settingsReplyFrame,
  usageReplyFrame,
} from "./desktop-translator-replies.policy.ts";
import { interruptAction } from "./desktop-translator-turns.service.ts";
import { sessionUsageOf } from "./desktop-translator-usage.service.ts";
import { emptyTranslatorOutput, framedWire, wireObject } from "./translator-wire.policy.ts";

const DEFAULT_CONTEXT_WINDOW = 200_000;

function handleInitialize(host: DesktopHost, requestId: string): TranslatorOutput {
  const available = host.context?.negotiation.available.actions ?? [];
  const unavailable = host.context?.negotiation.unavailable.actions ?? [];
  let state = "idle";
  if (host.activeTurn !== undefined) {
    state = "running";
  }
  const initReply = wireObject([
    ["session_state", state],
    ["current_permission_mode", host.permissionMode],
    ["capabilities", available],
    ["unavailable_actions", unavailable],
  ]);
  const frames = [controlOkFrame(requestId, initReply)];
  if (!host.hasEmittedInit) {
    host.hasEmittedInit = true;
    frames.push(
      systemInitFrame({
        sessionId: host.sessionId,
        uuid: host.nextUuid(),
        model: host.model,
        permissionMode: host.permissionMode,
        capabilities: available,
      }),
    );
  }
  return { frames, actions: [] };
}

function handleInterrupt(host: DesktopHost, requestId: string): TranslatorOutput {
  if (!host.hasAction("interrupt")) {
    return { frames: [controlErrorFrame(requestId, "interrupt unavailable")], actions: [] };
  }
  if (host.activeTurn === undefined) {
    if (host.hasAction("interrupt_session")) {
      // The session may still have a held prompt, a silent wake, or a message not yet sent.
      return {
        frames: [controlOkFrame(requestId)],
        actions: [host.makeAction(host.nextActionId("interrupt"), "interrupt_session", { payload: {} })],
      };
    }
    // The messages on their way to the program are what the person stopped, though no turn has them yet.
    host.messages.stopWaiting();
    return { frames: [controlOkFrame(requestId)], actions: [] };
  }
  host.activeTurn.isInterrupted = true;
  return {
    frames: [controlOkFrame(requestId)],
    actions: [interruptAction(host, host.nextActionId("interrupt"), host.activeTurn.turn)],
  };
}

function handleSetting(
  host: DesktopHost,
  requestId: string,
  { setting, value }: { readonly setting: "model" | "effort" | "mode"; readonly value: unknown },
): TranslatorOutput {
  const subtype: DesktopSetting = `set_${setting}`;
  const hasOwnSession = host.context?.catalog.facts.sessionReply !== undefined;
  // A model change that names none goes back to the default, which the session knows.
  const isToDefault = hasOwnSession && setting === "model" && value === undefined;
  if (!(isName(value) || isToDefault)) {
    if (setting === "effort") {
      return { frames: [controlOkFrame(requestId, { effortLevel: host.effort })], actions: [] };
    }
    return { frames: [controlErrorFrame(requestId, `missing ${setting}`)], actions: [] };
  }
  if (!host.hasAction(subtype)) {
    return { frames: [controlErrorFrame(requestId, `${subtype} unavailable`)], actions: [] };
  }
  // Desktop may reuse an id while an earlier setting is still being answered. Each attempt has its own receipt.
  let id = requestId;
  if (hasOwnSession) {
    id = host.nextActionId("setting");
  }
  let payload: Fields = {};
  if (isName(value)) {
    host.pendingControls.set(id, { requestId, subtype, requestedValue: value });
    payload = { value, [setting]: value };
  } else {
    host.pendingControls.set(id, { requestId, subtype });
  }
  return {
    frames: [],
    actions: [host.makeAction(id, subtype, { payload, target: { kind: "config", id: setting } })],
  };
}

function handleStopTask(host: DesktopHost, requestId: string, taskId: unknown): TranslatorOutput {
  if (host.context?.catalog.facts.sessionReply !== undefined && !(isName(taskId) && host.tasks.has(taskId))) {
    if (host.hasAction("stop_carried_task")) {
      // The session also owns the diagnostic for a malformed Stop. Never make up a row id.
      const payload = { ...(isName(taskId) && { task: taskId }) };
      const id = host.nextActionId("stop");
      host.pendingControls.set(id, { requestId, subtype: "stop_task" });
      return { frames: [], actions: [host.makeAction(id, "stop_carried_task", { payload })] };
    }
    let reply = stopReplyOf(requestId, { owner: "none", outcome: "malformed" }, "");
    if (isName(taskId)) {
      reply = stopReplyOf(requestId, { owner: "none", outcome: "not_found" }, taskId);
    }
    return { frames: [framedWire(reply.frame)], actions: [] };
  }
  if (!isName(taskId)) {
    return { frames: [controlErrorFrame(requestId, "missing task_id")], actions: [] };
  }
  const task = host.tasks.get(taskId);
  if (task === undefined || task.stop === undefined || !host.hasAction("stop_task")) {
    return { frames: [controlErrorFrame(requestId, "task cannot be stopped")], actions: [] };
  }
  const id = host.nextActionId("stop");
  host.pendingControls.set(id, { requestId, subtype: "stop_task" });
  return {
    frames: [],
    actions: [
      host.makeAction(id, "stop_task", {
        payload: { task: task.target ?? taskId, capability: task.stop },
        target: { kind: "task", id: task.target ?? taskId },
      }),
    ],
  };
}

/** Whether a settings write only sets the effort, which has an action of its own. */
function isEffortAlone(settings: JsonRecord | undefined): boolean {
  const { effort, notTaken } = flagWriteOf(settings);
  return effort !== undefined && notTaken.length === 0 && settings?.permissions === undefined;
}

/** Only named session operations go to the program. Stops, cards and configuration keep their targeted actions. */
function sessionRequestOf(
  host: DesktopHost,
  requestId: string,
  request: Fields,
): TranslatorOutput | undefined {
  if (host.context?.catalog.facts.sessionReply === undefined || !isJsonRecord(request)) {
    return undefined;
  }
  const name = requestNameOf(request);
  if (name === undefined) {
    return {
      frames: [framedWire(brokenLineReplyOf(requestId, stringField(request, "subtype")))],
      actions: [],
    };
  }
  if (!(isQueued(name) || isServedOn(name, "at-once") || isServedOn(name, "drain"))) {
    return { frames: [framedWire(unservedReplyOf(requestId, name))], actions: [] };
  }
  if (!(isSessionRequest(name) && host.hasAction(name))) {
    return undefined;
  }
  if (name === "apply_flag_settings" && isEffortAlone(recordField(request, "settings"))) {
    return undefined;
  }
  let payload = requestFieldsOf(name, request);
  const { tool_use_id: toolUse } = payload;
  if (name === "background_tasks" && isName(toolUse)) {
    // Desktop knows a command left running by the call it drew, and the session by the task's name. A call open
    // now under that id, which a later connection may use again, is the one Desktop asks of.
    const isOpenAgain = [...host.openCalls.values()].includes(toolUse);
    const own = ownNameOf(host.taskCalls, { toolUse, isOpenAgain });
    payload = { ...payload, ...Object.fromEntries([["tool_use_id", own]]) };
  }
  const id = host.nextActionId("request");
  host.pendingControls.set(id, { requestId, subtype: name });
  return { frames: [], actions: [host.makeAction(id, name, { payload })] };
}

/** The session's answer, once, only for the operation the client asked. It can never be a new request. */
function sessionReplyOf(host: DesktopHost, payload: Fields): TranslatorOutput {
  const { action, name, result, status, detail, code } = payload;
  if (!(isName(action) && isName(name) && isSessionRequest(name))) {
    return emptyTranslatorOutput();
  }
  const pending = host.pendingControls.get(action);
  if (pending?.subtype !== name) {
    return emptyTranslatorOutput();
  }
  host.pendingControls.delete(action);
  const { requestId } = pending;
  if (status === "done" && isObject(result) && payload.isClipped !== true) {
    return { frames: [controlOkFrame(requestId, result)], actions: [] };
  }
  let error = "the session gave no complete answer";
  if (isName(detail)) {
    error = detail;
  }
  if (code === UNSUPPORTED_CODE) {
    return { frames: [framedWire(unsupportedReplyOf(requestId, error))], actions: [] };
  }
  return { frames: [controlErrorFrame(requestId, error)], actions: [] };
}

function handleDesktopControlRequest(host: DesktopHost, record: Fields): TranslatorOutput {
  const { request_id: requestId, request } = record;
  if (!(isName(requestId) && isObject(request))) {
    return emptyTranslatorOutput();
  }
  const served = sessionRequestOf(host, requestId, request);
  if (served !== undefined) {
    return served;
  }
  if (!isName(request.subtype)) {
    return emptyTranslatorOutput();
  }
  switch (request.subtype) {
    case "initialize":
      return handleInitialize(host, requestId);
    case "interrupt":
      return handleInterrupt(host, requestId);
    case "set_model":
      return handleSetting(host, requestId, { setting: "model", value: request.model });
    case "apply_flag_settings": {
      let effort: unknown;
      if (isObject(request.settings)) {
        effort = request.settings.effortLevel;
      }
      return handleSetting(host, requestId, { setting: "effort", value: effort });
    }
    case "set_permission_mode":
      return handleSetting(host, requestId, { setting: "mode", value: request.mode });
    case "get_settings":
      return { frames: [settingsReplyFrame(requestId, host)], actions: [] };
    case "get_context_usage": {
      const reply = contextUsageReplyFrame(requestId, {
        model: host.model,
        contextTokens: host.contextTokens ?? 0,
        maxTokens: host.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      });
      return { frames: [reply], actions: [] };
    }
    case "get_usage":
      return {
        frames: [
          usageReplyFrame(requestId, { spendUsd: host.spendUsd, modelUsage: sessionUsageOf(host.lastUse) }),
        ],
        actions: [],
      };
    case "stop_task":
      return handleStopTask(host, requestId, request.task_id);
    default:
      return {
        frames: [controlErrorFrame(requestId, `unsupported request ${request.subtype}`)],
        actions: [],
      };
  }
}

export { handleDesktopControlRequest, sessionReplyOf };
