import type { CoreFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { framedWire, wireObject } from "./translator-wire.policy.ts";

const ACP_PROTOCOL_VERSION = 1;
const METHOD_NOT_FOUND_CODE = -32_601;
const SERVER_ERROR_CODE = -32_000;

type RpcId = string | number;

function isRpcId(value: unknown): value is RpcId {
  return (
    (typeof value === "string" && value.length > 0) || (typeof value === "number" && Number.isFinite(value))
  );
}

function jsonRpcResult(id: RpcId, result: Fields): string {
  return framedWire({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: RpcId, code: number, options: { readonly message: string }): string {
  return framedWire({ jsonrpc: "2.0", id, error: { code, message: options.message } });
}

function jsonRpcNotification(method: string, params: Fields): string {
  return framedWire({ jsonrpc: "2.0", method, params });
}

function jsonRpcRequest(id: RpcId, method: string, options: { readonly params: Fields }): string {
  return framedWire({ jsonrpc: "2.0", id, method, params: options.params });
}

function extractAcpPromptText(params: Fields): string {
  if (!Array.isArray(params.prompt)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of params.prompt) {
    if (isObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("");
}

function sessionUpdateFrame(sessionId: string, update: Fields): string {
  return jsonRpcNotification("session/update", { sessionId, update });
}

function agentMessageChunkFrame(sessionId: string, text: string): string {
  return sessionUpdateFrame(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
}

function requestPermissionRpcFrame(options: {
  readonly rpcId: string;
  readonly sessionId: string;
  readonly callId: string;
  readonly title: string;
  readonly kind?: string | undefined;
  readonly rawInput?: Fields | undefined;
}): string {
  return jsonRpcRequest(options.rpcId, "session/request_permission", {
    params: {
      sessionId: options.sessionId,
      toolCall: wireObject([
        ["toolCallId", options.callId],
        ["title", options.title],
        ["kind", options.kind],
        ["rawInput", options.rawInput],
      ]),
      options: [
        { optionId: "allow_once", name: "Allow", kind: "allow_once" },
        { optionId: "reject_once", name: "Deny", kind: "reject_once" },
      ],
    },
  });
}

function elicitationRpcFrame(options: {
  readonly rpcId: string;
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly message?: string | undefined;
  readonly input?: Fields | undefined;
}): string {
  return jsonRpcRequest(options.rpcId, "elicitation/create", {
    params: wireObject([
      ["sessionId", options.sessionId],
      ["promptId", options.promptId],
      ["toolCallId", options.callId],
      ["message", options.message],
      ["input", options.input],
    ]),
  });
}

function taskUpdateFrame(options: {
  readonly sessionId: string;
  readonly taskId: string;
  readonly kind: string;
  readonly status: "in_progress" | "completed" | "failed" | "cancelled";
}): string {
  return sessionUpdateFrame(
    options.sessionId,
    wireObject([
      ["sessionUpdate", "tool_call_update"],
      ["toolCallId", options.taskId],
      ["kind", options.kind],
      ["status", options.status],
    ]),
  );
}

function acpConfigOptionsOf(model: string, effort: string): readonly Fields[] {
  return [
    { id: "model", currentValue: model, options: [{ value: model, name: model }] },
    { id: "thought_level", currentValue: effort, options: [{ value: effort, name: effort }] },
  ];
}

function taskFrame(
  sessionId: string,
  fact: Extract<CoreFact, { name: "taskStarted" | "taskEnded" }>,
): string {
  const taskId = fact.payload.task;
  if (fact.name === "taskStarted") {
    return taskUpdateFrame({ sessionId, taskId, kind: fact.payload.kind, status: "in_progress" });
  }
  let status: "completed" | "failed" | "cancelled" = "cancelled";
  if (fact.payload.status === "succeeded") {
    status = "completed";
  } else if (fact.payload.status === "failed") {
    status = "failed";
  }
  return taskUpdateFrame({ sessionId, taskId, kind: "task", status });
}

export type { RpcId };
export {
  ACP_PROTOCOL_VERSION,
  acpConfigOptionsOf,
  agentMessageChunkFrame,
  elicitationRpcFrame,
  extractAcpPromptText,
  isRpcId,
  jsonRpcError,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResult,
  METHOD_NOT_FOUND_CODE,
  requestPermissionRpcFrame,
  SERVER_ERROR_CODE,
  sessionUpdateFrame,
  taskFrame,
  taskUpdateFrame,
};
