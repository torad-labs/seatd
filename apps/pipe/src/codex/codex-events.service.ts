import type { JsonRecord } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { controlCancelRequest, mcpMessageRequest } from "../acp/acp-control-frames.policy.ts";
import type { CodexConnection, CodexState } from "./codex.types.ts";
import { endTurnAsLost } from "./codex-turn-completion.service.ts";

/*
 * The approval and MCP bridge between `codex app-server` and Desktop for `seatd-pipe --codex`, and letting go of a
 * Codex that died. What each line Codex sends does is `codex-incoming.service.ts`.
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
function detachDeadCodexSession(state: CodexState, connection: CodexConnection): void {
  try {
    if (state.live?.connection !== connection) {
      return;
    }
    endTurnAsLost(state, "codex app-server exited");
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

export {
  detachDeadCodexSession,
  dropApprovals,
  forwardSdkToDesktop,
  JSON_RPC_INTERNAL_ERROR,
  settlePendingMcp,
};
