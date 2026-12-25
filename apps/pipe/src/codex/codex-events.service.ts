import type { JsonRecord } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { controlCancelRequest, mcpMessageRequest } from "../acp/acp-control-frames.policy.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import type { CodexConnection, CodexLineState, CodexState, PendingMcp } from "./codex.types.ts";
import { withdrawAsks } from "./codex-asks.service.ts";
import { endTurnAsLost } from "./codex-turn-completion.service.ts";

/*
 * The MCP bridge between `codex app-server` and Desktop for `seatd-pipe --codex`, and letting go of a Codex that died.
 * What each line Codex sends does is `codex-incoming.service.ts`; what Codex asks the person is
 * `codex-asks.service.ts`.
 */

/** How MCP says a request is no longer waited for. */
const CANCELLED_NOTICE = "notifications/cancelled";

/**
 * Codex no longer waits for the call `requestId` on Desktop. Desktop's server is told as MCP says it, so what it was
 * doing for the call stops, and Desktop to drop the request; an answer arriving later finds no call.
 */
function giveUpMcpCall(state: CodexLineState, requestId: string, pending: PendingMcp): void {
  state.pendingMcp.delete(requestId);
  const { serverName, rpcId } = pending;
  if (rpcId !== undefined) {
    const message: JsonRecord = {
      jsonrpc: "2.0",
      method: CANCELLED_NOTICE,
      params: { requestId, reason: "codex no longer waits for the call" },
    };
    state.deps.writeLine(mcpMessageRequest(state.deps.uuid(), { serverName, message }));
  }
  state.deps.writeLine(controlCancelRequest(requestId));
  pending.deferred.resolve(undefined);
}

/** Codex waits for none of its calls on Desktop any more: the turn was stopped, or Codex died. */
function giveUpMcpCalls(state: CodexLineState): void {
  for (const [requestId, pending] of [...state.pendingMcp]) {
    giveUpMcpCall(state, requestId, pending);
  }
}

/**
 * Hands Desktop a message of Codex's for one of Desktop's own MCP servers, and answers with Desktop's reply however
 * long it takes: a call may wait for the person. The wait ends with that reply, when Codex gives the call up (it says
 * so, hangs up, or its turn is stopped), or when Desktop or Codex is gone.
 */
function forwardSdkToDesktop(
  state: CodexState,
  serverName: string,
  asked: { readonly message: JsonRecord; readonly signal: AbortSignal | undefined },
): Promise<JsonRecord | undefined> {
  const { message, signal } = asked;
  if (state.isDesktopInputClosed) {
    return Promise.resolve(undefined);
  }
  if (message.method === CANCELLED_NOTICE) {
    const named = recordField(message, "params")?.requestId;
    const calls = [...state.pendingMcp].filter(
      ([, open]) => open.serverName === serverName && open.rpcId === named,
    );
    const [call] = calls;
    // Codex numbers its calls anew on each connection, so a number two open calls have names neither.
    if (call !== undefined && calls.length === 1) {
      giveUpMcpCall(state, ...call);
    }
    return Promise.resolve(undefined);
  }
  const requestId = state.deps.uuid();
  let forDesktop = message;
  if (message.id !== undefined) {
    // Desktop tells a server's open calls apart by their ids alone, and two of Codex's connections can use the same.
    forDesktop = { ...message, id: requestId };
  }
  const pending: PendingMcp = { serverName, rpcId: message.id, deferred: Promise.withResolvers() };
  state.pendingMcp.set(requestId, pending);
  signal?.addEventListener("abort", () => {
    if (state.pendingMcp.has(requestId)) {
      giveUpMcpCall(state, requestId, pending);
    }
  });
  state.deps.writeLine(mcpMessageRequest(requestId, { serverName, message: forDesktop }));
  return pending.deferred.promise;
}

/** Desktop is gone: every SDK MCP call still waiting on it is answered with nothing. */
function settlePendingMcp(state: CodexState): void {
  for (const pending of state.pendingMcp.values()) {
    pending.deferred.resolve(undefined);
  }
  state.pendingMcp.clear();
}

/**
 * Lets go of a dead `codex app-server`: fails its running turn, refuses its open approvals and MCP calls,
 * forgets the live thread, and always closes the connection so no child process is leaked.
 */
function detachDeadCodexSession(state: CodexState, connection: CodexConnection): void {
  try {
    if (state.live?.connection !== connection) {
      return;
    }
    endTurnAsLost(state, "codex app-server exited");
    if (state.isClosed) {
      return;
    }
    withdrawAsks(state);
    giveUpMcpCalls(state);
    state.live.drawer.close();
    state.live = undefined;
    state.lastUsage = EMPTY_USAGE;
    state.preCompactionTokens = undefined;
  } finally {
    connection.close();
  }
}

export { detachDeadCodexSession, forwardSdkToDesktop, giveUpMcpCalls, settlePendingMcp };
