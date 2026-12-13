import type { AcpConnection, JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import {
  canUseToolRequest,
  controlCancelRequest,
  mcpMessageRequest,
} from "../acp/acp-control-frames.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexState, LiveCodex } from "./codex.types.ts";
import { compactCodexThread } from "./codex-compaction.service.ts";
import { unpromptedDecisionOf } from "./codex-permission.policy.ts";
import { codexApprovalCardOf, codexItemResultOf, codexToolUpdateOf } from "./codex-protocol.policy.ts";
import { codexUsageOf, contextTokensOf } from "./codex-usage.policy.ts";

/*
 * Incoming `codex app-server` event/request handling and approval/MCP bridge helpers for `seatd-pipe --codex`.
 */

const JSON_RPC_INTERNAL_ERROR = -32_603;
const DEFAULT_MCP_TIMEOUT_MS = 60_000;

function dropApprovals(state: CodexState): void {
  for (const [questionId, rpcId] of state.pendingApprovals.entries()) {
    state.live?.connection.respond(rpcId, { decision: "decline" });
    state.deps.writeLine(controlCancelRequest(questionId));
  }
  state.pendingApprovals.clear();
}

function expirePendingMcp(
  state: CodexState,
  requestId: string,
  options: { readonly serverName: string; readonly timeoutMs: number },
): void {
  const pending = state.pendingMcp.get(requestId);
  if (pending === undefined) {
    return;
  }
  state.pendingMcp.delete(requestId);
  const errorMessage = `Desktop MCP call to ${options.serverName} timed out after ${options.timeoutMs}ms`;
  state.deps.log(`seatd-pipe --codex: ${errorMessage}`);
  if (pending.rpcId !== undefined) {
    pending.deferred.resolve({
      jsonrpc: "2.0",
      id: pending.rpcId,
      error: { code: JSON_RPC_INTERNAL_ERROR, message: errorMessage },
    });
    return;
  }
  pending.deferred.resolve(undefined);
}

function forwardSdkToDesktop(
  state: CodexState,
  serverName: string,
  message: JsonRecord,
): Promise<JsonRecord | undefined> {
  if (state.isDesktopInputClosed) {
    return Promise.resolve(undefined);
  }
  const requestId = state.deps.uuid();
  const deferred = Promise.withResolvers<JsonRecord | undefined>();
  const timeoutMs = state.deps.mcpTimeoutMs ?? DEFAULT_MCP_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutMs > 0) {
    timer = setTimeout(() => expirePendingMcp(state, requestId, { serverName, timeoutMs }), timeoutMs);
    timer.unref();
  }
  state.pendingMcp.set(requestId, { rpcId: message.id, deferred, timer });
  state.deps.writeLine(mcpMessageRequest(requestId, { serverName, message }));
  return deferred.promise;
}

function handleCodexApproval(state: CodexState, method: string, rpcId: JsonValue, params: JsonRecord): void {
  const { live } = state;
  if (live === undefined) {
    return;
  }
  if (state.isDesktopInputClosed) {
    live.connection.respond(rpcId, { decision: "decline" });
    return;
  }
  const decision = unpromptedDecisionOf(state.permissionMode);
  if (decision !== undefined) {
    live.connection.respond(rpcId, { decision });
    return;
  }
  const card = codexApprovalCardOf(method, params);
  const questionId = state.deps.uuid();
  const toolUseId = stringField(params, "itemId") ?? questionId;
  state.pendingApprovals.set(questionId, rpcId);
  state.deps.writeLine(canUseToolRequest(questionId, { toolUseId, card }));
}

function handleCompletedItem(live: LiveCodex, entry: JsonRecord): void {
  const toolCallId = stringField(entry, "id");
  if (toolCallId === undefined) {
    return;
  }
  const done = codexItemResultOf(entry);
  let status = "completed";
  if (done.isError) {
    status = "failed";
  }
  live.drawer.onUpdate({ sessionUpdate: "tool_call_update", toolCallId, status, rawOutput: done.text });
}

function handleItemNotification(live: LiveCodex, method: string, params: JsonRecord): boolean {
  if (method === "item/agentMessage/delta") {
    live.drawer.onUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { text: stringField(params, "delta") ?? "" },
    });
    return true;
  }
  if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
    live.drawer.onUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { text: stringField(params, "delta") ?? "" },
    });
    return true;
  }
  const entry = recordField(params, "item");
  if (method === "item/started" && entry !== undefined) {
    const toolUpdate = codexToolUpdateOf(entry);
    if (toolUpdate !== undefined) {
      live.drawer.onUpdate(toolUpdate);
    }
    return true;
  }
  if (method === "item/completed" && entry !== undefined) {
    handleCompletedItem(live, entry);
    return true;
  }
  return false;
}

function updateUsage(state: CodexState, params: JsonRecord): void {
  const { usage, contextWindow, isCompactedSize } = codexUsageOf(params);
  if (contextWindow !== undefined && contextWindow > 0) {
    state.contextWindow = contextWindow;
  }
  if (usage === undefined) {
    return;
  }
  // A shrink can arrive after the compaction item. Only a new call ends the pre-compaction baseline.
  if (isCompactedSize) {
    state.preCompactionTokens ??= contextTokensOf(state.lastUsage);
  } else {
    state.preCompactionTokens = undefined;
  }
  state.lastUsage = usage;
}

function handleCodexNotification(state: CodexState, method: string, params: JsonRecord): void {
  const { live } = state;
  if (live === undefined || handleItemNotification(live, method, params)) {
    return;
  }
  if (
    method === "thread/tokenUsage/updated" &&
    (params.threadId === undefined || params.threadId === live.threadId)
  ) {
    updateUsage(state, params);
  } else if (method === "turn/completed") {
    const turn = recordField(params, "turn");
    const completedTurnId = stringField(turn, "id") ?? stringField(params, "turnId");
    if (
      completedTurnId !== undefined &&
      state.activeTurnId !== undefined &&
      completedTurnId !== state.activeTurnId
    ) {
      return;
    }
    const errorMessage = stringField(recordField(turn, "error"), "message");
    state.activeTurnDone?.resolve({ status: stringField(turn, "status"), error: errorMessage });
    state.activeTurnDone = undefined;
    state.activeTurnId = undefined;
    state.isInterruptAsked = false;
  }
}

/** A compaction Codex reported: a `contextCompaction` item, or the deprecated `thread/compacted` notice. */
function compactionEventOf(
  method: string,
  params: JsonRecord,
): { readonly turnId: string | undefined; readonly via: "item" | "notice" } | undefined {
  const turnId = stringField(params, "turnId");
  if (method === "thread/compacted") {
    return { turnId, via: "notice" };
  }
  if (
    method === "item/completed" &&
    stringField(recordField(params, "item"), "type") === "contextCompaction"
  ) {
    return { turnId, via: "item" };
  }
  return undefined;
}

/**
 * Handles one message from `codex app-server`. A compaction returns the promise of writing it, and nothing after
 * it is handled until it is written, so no later step is drawn before the boundary.
 */
function dispatchCodexMessage(
  state: CodexState,
  connection: AcpConnection,
  message: JsonRecord,
): Promise<void> | undefined {
  const method = stringField(message, "method");
  if (method === undefined) {
    return undefined;
  }
  const params = recordField(message, "params") ?? {};
  if (message.id === undefined) {
    const compaction = compactionEventOf(method, params);
    if (compaction !== undefined && state.live !== undefined) {
      return compactCodexThread(state, state.live, compaction);
    }
    handleCodexNotification(state, method, params);
    return undefined;
  }
  if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
    handleCodexApproval(state, method, message.id, params);
    return undefined;
  }
  connection.refuse(message.id, { code: JSON_RPC_INTERNAL_ERROR, message: `unsupported request ${method}` });
  return undefined;
}

/** Answers every SDK MCP call still waiting on Desktop with nothing, so the bridge never holds one open. */
function settlePendingMcp(state: CodexState): void {
  for (const pending of state.pendingMcp.values()) {
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
    pending.deferred.resolve(undefined);
  }
  state.pendingMcp.clear();
}

/**
 * Lets go of a dead `codex app-server`: fails its running turn, refuses its open approvals and MCP calls,
 * forgets the live thread, and always closes the connection so no child process is leaked.
 */
function detachDeadCodexSession(state: CodexState, connection: AcpConnection): void {
  try {
    if (state.live?.connection !== connection) {
      return;
    }
    state.activeTurnDone?.resolve({ status: "failed", error: "codex app-server exited" });
    state.activeTurnDone = undefined;
    state.activeTurnId = undefined;
    state.isInterruptAsked = false;
    if (state.isClosed) {
      return;
    }
    dropApprovals(state);
    settlePendingMcp(state);
    state.live.drawer.close();
    state.live = undefined;
    state.lastUsage = EMPTY_USAGE;
    state.preCompactionTokens = undefined;
  } finally {
    connection.close();
  }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function drainCodexIncoming(state: CodexState, connection: AcpConnection): void {
  void (async (): Promise<void> => {
    try {
      for await (const message of connection.incoming()) {
        await dispatchCodexMessage(state, connection, message);
      }
    } catch (error: unknown) {
      state.deps.log(`seatd-pipe --codex: incoming stream failed: ${describeError(error)}`);
    }
    detachDeadCodexSession(state, connection);
  })().catch((error: unknown) => {
    state.deps.log(`seatd-pipe --codex: incoming drain failed: ${describeError(error)}`);
    detachDeadCodexSession(state, connection);
  });
}

export {
  detachDeadCodexSession,
  drainCodexIncoming,
  dropApprovals,
  forwardSdkToDesktop,
  JSON_RPC_INTERNAL_ERROR,
  settlePendingMcp,
};
