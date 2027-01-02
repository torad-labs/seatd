import type { JsonRecord } from "./acp.types.ts";
import { controlCancelRequest, mcpMessageRequest } from "./acp-control-frames.policy.ts";
import { endHookCalls } from "./acp-desktop-check.service.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * The calls `agy` makes of Desktop's own MCP servers, each forwarded as an `mcp_message` and waited for. A tool of
 * Desktop's may wait for the person, so nothing here says how long an answer may take: a call ends with Desktop's
 * answer, when its caller hangs up, when the person stops the turn, or with the session. One ended without an answer is
 * taken back from Desktop, whose late answer then finds nothing.
 */

const JSON_RPC_INTERNAL_ERROR = -32_603;

/** Forwards one message of `agy`'s to Desktop, and takes it back once `signal` says that nobody waits for it. */
async function forwardSdkMessage(
  state: AcpSessionState,
  call: {
    readonly serverName: string;
    readonly message: JsonRecord;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<JsonRecord | undefined> {
  const { serverName, message, signal } = call;
  if (state.isClosed || signal?.aborted === true) {
    return undefined;
  }
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  const requestId = state.deps.uuid();
  const deferred = Promise.withResolvers<JsonRecord | undefined>();
  const hangUp = (): void => cancelMcpCall(state, requestId, "the caller disconnected");
  state.pendingMcpCalls.set(requestId, { rpcId: message.id, deferred });
  signal?.addEventListener("abort", hangUp, { once: true });
  state.deps.writeLine(mcpMessageRequest(requestId, { serverName, message }));
  try {
    return await deferred.promise;
  } finally {
    signal?.removeEventListener("abort", hangUp);
  }
}

/** Ends the call `requestId` as failed, if it still waits. */
function failMcpCall(state: AcpSessionState, requestId: string, message: string): void {
  const call = state.pendingMcpCalls.get(requestId);
  state.pendingMcpCalls.delete(requestId);
  if (call?.rpcId === undefined) {
    call?.deferred.resolve(undefined);
    return;
  }
  call.deferred.resolve({
    jsonrpc: "2.0",
    id: call.rpcId,
    error: { code: JSON_RPC_INTERNAL_ERROR, message },
  });
}

/** Takes the call `requestId` back from Desktop, and ends it as failed for `reason`. */
function cancelMcpCall(state: AcpSessionState, requestId: string, reason: string): void {
  if (!state.isClosed) {
    state.deps.writeLine(controlCancelRequest(requestId));
  }
  failMcpCall(state, requestId, `Desktop MCP call cancelled: ${reason}`);
}

/** Takes back every call still waiting on Desktop: the person stopped the turn that waits for them. */
function cancelMcpCalls(state: AcpSessionState): void {
  for (const [requestId, { rpcId }] of [...state.pendingMcpCalls]) {
    if (rpcId !== undefined) {
      cancelMcpCall(state, requestId, "the user stopped the turn");
    }
  }
}

/** Answers every SDK MCP call and check still waiting on Desktop with nothing, so the bridge never holds one open. */
function settlePendingMcpCalls(state: AcpSessionState): void {
  endHookCalls(state);
  for (const pending of state.pendingMcpCalls.values()) {
    pending.deferred.resolve(undefined);
  }
  state.pendingMcpCalls.clear();
}

function settleMcpResponse(state: AcpSessionState, requestId: string, response: JsonRecord): void {
  const mcpCall = state.pendingMcpCalls.get(requestId);
  if (mcpCall === undefined) {
    return;
  }
  if (stringField(response, "subtype") !== "success") {
    failMcpCall(state, requestId, stringField(response, "error") ?? "Desktop MCP call failed");
    return;
  }
  const reply = recordField(recordField(response, "response"), "mcp_response");
  if (
    reply !== undefined &&
    reply.id === mcpCall.rpcId &&
    (reply.result !== undefined || reply.error !== undefined)
  ) {
    state.pendingMcpCalls.delete(requestId);
    mcpCall.deferred.resolve(reply);
    return;
  }
  failMcpCall(state, requestId, "Desktop returned an unmatched or incomplete MCP response");
}

export { cancelMcpCalls, forwardSdkMessage, settleMcpResponse, settlePendingMcpCalls };
