import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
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
import { emptyTranslatorOutput, wireObject } from "./translator-wire.policy.ts";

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
    // The messages on their way to the program are what the person stopped, though no turn has them yet.
    host.messages.stopWaiting();
    return { frames: [controlOkFrame(requestId)], actions: [] };
  }
  host.activeTurn.isInterrupted = true;
  return {
    frames: [controlOkFrame(requestId)],
    actions: [interruptAction(host, requestId, host.activeTurn.turn)],
  };
}

function handleSetting(
  host: DesktopHost,
  requestId: string,
  { setting, value }: { readonly setting: "model" | "effort" | "mode"; readonly value: unknown },
): TranslatorOutput {
  const subtype: DesktopSetting = `set_${setting}`;
  if (!isName(value)) {
    if (setting === "effort") {
      return { frames: [controlOkFrame(requestId, { effortLevel: host.effort })], actions: [] };
    }
    return { frames: [controlErrorFrame(requestId, `missing ${setting}`)], actions: [] };
  }
  if (!host.hasAction(subtype)) {
    return { frames: [controlErrorFrame(requestId, `${subtype} unavailable`)], actions: [] };
  }
  host.pendingControls.set(requestId, { requestId, subtype, requestedValue: value });
  const payload = { value, [setting]: value };
  return {
    frames: [],
    actions: [host.makeAction(requestId, subtype, { payload, target: { kind: "config", id: setting } })],
  };
}

function handleStopTask(host: DesktopHost, requestId: string, taskId: unknown): TranslatorOutput {
  if (!isName(taskId)) {
    return { frames: [controlErrorFrame(requestId, "missing task_id")], actions: [] };
  }
  const task = host.tasks.get(taskId);
  if (task === undefined || task.stop === undefined || !host.hasAction("stop_task")) {
    return { frames: [controlErrorFrame(requestId, "task cannot be stopped")], actions: [] };
  }
  host.pendingControls.set(requestId, { requestId, subtype: "stop_task" });
  return {
    frames: [],
    actions: [
      host.makeAction(requestId, "stop_task", {
        payload: { task: taskId, capability: task.stop },
        target: { kind: "task", id: taskId },
      }),
    ],
  };
}

function handleDesktopControlRequest(host: DesktopHost, record: Fields): TranslatorOutput {
  const { request_id: requestId, request } = record;
  if (!(isName(requestId) && isObject(request) && isName(request.subtype))) {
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

export { handleDesktopControlRequest };
