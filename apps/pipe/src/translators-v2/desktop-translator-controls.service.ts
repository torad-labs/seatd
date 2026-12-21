import type { ActionReceipt } from "@seatd/protocol/pipe-actions.types";
import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import type { TranslatorOutput } from "@seatd/protocol/pipe-translators.types";
import {
  contextUsageReplyFrame,
  controlErrorFrame,
  controlOkFrame,
  systemInitFrame,
  turnResultFrame,
} from "./desktop-translator.policy.ts";
import type { DesktopControlHost } from "./desktop-translator.types.ts";
import { emptyTranslatorOutput, wireObject } from "./translator-wire.policy.ts";

const DEFAULT_CONTEXT_WINDOW = 200_000;

function handleInitialize(host: DesktopControlHost, requestId: string): TranslatorOutput {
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

function handleInterrupt(host: DesktopControlHost, requestId: string): TranslatorOutput {
  if (!host.hasAction("interrupt")) {
    return { frames: [controlErrorFrame(requestId, "interrupt unavailable")], actions: [] };
  }
  if (host.activeTurn === undefined) {
    return { frames: [controlOkFrame(requestId)], actions: [] };
  }
  return {
    frames: [controlOkFrame(requestId)],
    actions: [
      host.makeAction(requestId, "interrupt", {
        payload: { turn: host.activeTurn.turn },
        target: { kind: "turn", id: host.activeTurn.turn },
      }),
    ],
  };
}

function handleModelOrEffort(
  host: DesktopControlHost,
  requestId: string,
  options: { readonly subtype: "set_model" | "set_effort"; readonly value: unknown },
): TranslatorOutput {
  if (!isName(options.value)) {
    if (options.subtype === "set_effort") {
      return { frames: [controlOkFrame(requestId, { effortLevel: host.effort })], actions: [] };
    }
    return { frames: [controlErrorFrame(requestId, "missing model")], actions: [] };
  }
  if (!host.hasAction(options.subtype)) {
    return { frames: [controlErrorFrame(requestId, `${options.subtype} unavailable`)], actions: [] };
  }
  host.pendingControls.set(requestId, { requestId, subtype: options.subtype, requestedValue: options.value });
  let targetId = "model";
  let payload: Fields = { value: options.value, model: options.value };
  if (options.subtype === "set_effort") {
    targetId = "effort";
    payload = { value: options.value, effort: options.value };
  }
  return {
    frames: [],
    actions: [
      host.makeAction(requestId, options.subtype, { payload, target: { kind: "config", id: targetId } }),
    ],
  };
}

function handleStopTask(host: DesktopControlHost, requestId: string, taskId: unknown): TranslatorOutput {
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

function handleDesktopControlRequest(host: DesktopControlHost, record: Fields): TranslatorOutput {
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
      return handleModelOrEffort(host, requestId, { subtype: "set_model", value: request.model });
    case "apply_flag_settings": {
      let effort: unknown;
      if (isObject(request.settings)) {
        effort = request.settings.effortLevel;
      }
      return handleModelOrEffort(host, requestId, { subtype: "set_effort", value: effort });
    }
    case "get_settings":
      return {
        frames: [controlOkFrame(requestId, { model: host.model, effortLevel: host.effort })],
        actions: [],
      };
    case "get_context_usage": {
      const reply = contextUsageReplyFrame(requestId, {
        model: host.model,
        contextTokens: host.contextTokens ?? 0,
        maxTokens: host.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      });
      return { frames: [reply], actions: [] };
    }
    case "get_usage": {
      const totals = wireObject([
        ["tokens", host.tokens],
        ["total_cost_usd", host.spendUsd],
      ]);
      return { frames: [controlOkFrame(requestId, totals)], actions: [] };
    }
    case "stop_task":
      return handleStopTask(host, requestId, request.task_id);
    default:
      return {
        frames: [controlErrorFrame(requestId, `unsupported request ${request.subtype}`)],
        actions: [],
      };
  }
}

function handleDesktopControlResponse(host: DesktopControlHost, record: Fields): TranslatorOutput {
  const { response } = record;
  if (!(isObject(response) && isName(response.request_id))) {
    return emptyTranslatorOutput();
  }
  const card = host.openCards.get(response.request_id);
  if (card === undefined) {
    return emptyTranslatorOutput();
  }
  host.openCards.delete(response.request_id);
  let body: Fields = {};
  if (isObject(response.response)) {
    body = response.response;
  }
  const actionId = host.nextActionId(card.kind);
  if (card.kind === "question") {
    let source: Fields = body;
    if (isObject(body.updatedInput)) {
      source = body.updatedInput;
    }
    let answers: Fields = {};
    if (isObject(source.answers)) {
      ({ answers } = source);
    }
    return {
      frames: [],
      actions: [
        host.makeAction(actionId, "question", {
          payload: {
            native: card.native,
            prompt: card.prompt,
            call: card.call,
            ...(card.callFingerprint !== undefined && { callFingerprint: card.callFingerprint }),
            answers,
          },
          target: { kind: "prompt", id: card.prompt },
        }),
      ],
    };
  }
  let decision = "deny";
  if (body.behavior === "allow") {
    decision = "allow";
  }
  return {
    frames: [],
    actions: [
      host.makeAction(actionId, "permission", {
        payload: {
          native: card.native,
          prompt: card.prompt,
          call: card.call,
          ...(card.callFingerprint !== undefined && { callFingerprint: card.callFingerprint }),
          decision,
        },
        target: { kind: "prompt", id: card.prompt },
      }),
    ],
  };
}

function handleDesktopControlOutcome(host: DesktopControlHost, receipt: ActionReceipt): string[] {
  const pending = host.pendingControls.get(receipt.id);
  if (pending === undefined || (receipt.outcome !== "applied" && receipt.outcome !== "refused")) {
    return [];
  }
  host.pendingControls.delete(receipt.id);
  const isFailed = receipt.outcome === "refused";
  if (pending.subtype === "clear") {
    if (!isFailed || host.pendingClear === undefined) {
      return [];
    }
    const clear = host.pendingClear;
    host.pendingClear = undefined;
    const status = receipt.detail ?? receipt.reason ?? receipt.outcome;
    return [
      turnResultFrame({
        sessionId: host.sessionId,
        uuid: host.nextUuid(),
        userMessageUuid: clear.uuid,
        status,
        reply: null,
        tokens: host.tokens,
        spendUsd: host.spendUsd,
      }),
    ];
  }
  if (isFailed) {
    return [controlErrorFrame(pending.requestId, receipt.detail ?? receipt.reason ?? receipt.outcome)];
  }
  if (pending.subtype === "set_model" && pending.requestedValue !== undefined) {
    host.model = pending.requestedValue;
    return [controlOkFrame(pending.requestId, { model: host.model })];
  }
  if (pending.subtype === "set_effort" && pending.requestedValue !== undefined) {
    host.effort = pending.requestedValue;
    return [controlOkFrame(pending.requestId, { effortLevel: host.effort })];
  }
  return [controlOkFrame(pending.requestId)];
}

export { handleDesktopControlOutcome, handleDesktopControlRequest, handleDesktopControlResponse };
