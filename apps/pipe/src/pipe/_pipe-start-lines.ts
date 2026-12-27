import { wireOf } from "./_pipe-start-wire.ts";
import type { ToolCall } from "./pipe-start-call.policy.ts";
import { toolCallOf } from "./pipe-start-call.policy.ts";

/*
 * The lines of a `ccd_session` call and its answer that the call and answer tests of the `start_session` model share
 * (docs/architecture.md section 2.1).
 */

const SERVER = "ccd_session";
const RPC_ID = 7;

function callLine(args: Record<string, unknown>, more: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "control_request",
    ...wireOf([["request_id", "req-1"]]),
    request: {
      subtype: "mcp_message",
      ...wireOf([["server_name", SERVER]]),
      message: {
        jsonrpc: "2.0",
        id: RPC_ID,
        method: "tools/call",
        params: { name: "start_session", arguments: args },
      },
    },
    ...more,
  });
}

function callOf(args: Record<string, unknown>): ToolCall {
  const call = toolCallOf(callLine(args));
  if (call === undefined) {
    throw new Error("the line carries no call");
  }
  return call;
}

function answerLine(mcpResponse: Record<string, unknown>, requestId = "req-1"): string {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      ...wireOf([["request_id", requestId]]),
      response: wireOf([["mcp_response", mcpResponse]]),
    },
  });
}

export { answerLine, callLine, callOf, RPC_ID, SERVER };
