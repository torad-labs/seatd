import type { JsonRecord } from "../acp/acp.types.ts";
import { EMPTY_USAGE } from "../acp/acp-control.policy.ts";
import { controlCancelRequest, mcpMessageRequest } from "../acp/acp-control-frames.policy.ts";
import { recordField } from "../acp/acp-json.policy.ts";
import type { SdkCaller } from "../acp/acp-sdk-bridge.types.ts";
import type { CodexConnection, CodexLineState, CodexState, LiveCodex, PendingMcp } from "./codex.types.ts";
import { withdrawAsks, withdrawAsksOf } from "./codex-asks.service.ts";
import { endTurnSteps } from "./codex-stop-step.service.ts";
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

/**
 * Hands Desktop a message of Codex's for one of Desktop's own MCP servers, and answers with Desktop's reply however
 * long it takes: a call may wait for the person. The wait ends with that reply, when Codex gives the call up (it says
 * so or hangs up), or when Desktop or Codex is gone. A turn's end gives up none: Codex says so of each call it drops
 * (codex-cli 0.170.0, `RequestCancellation::OnDrop`), and a subagent's goes on.
 */
function forwardSdkToDesktop(
  state: CodexState,
  serverName: string,
  asked: { readonly message: JsonRecord; readonly caller: SdkCaller | undefined },
): Promise<JsonRecord | undefined> {
  const { message, caller } = asked;
  const session = caller?.session;
  if (state.isDesktopInputClosed) {
    return Promise.resolve(undefined);
  }
  if (message.method === CANCELLED_NOTICE) {
    const named = recordField(message, "params")?.requestId;
    const call = [...state.pendingMcp].find(
      ([, open]) => open.serverName === serverName && open.session === session && open.rpcId === named,
    );
    if (call !== undefined) {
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
  const pending: PendingMcp = { serverName, session, rpcId: message.id, deferred: Promise.withResolvers() };
  state.pendingMcp.set(requestId, pending);
  caller?.signal.addEventListener("abort", () => {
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
 * The Codex `live` is being let go: its subagents stop with it, whatever it, they or the session about it still asked is
 * asked no longer, its calls on Desktop are given up, and what its background work comes to is no longer told.
 */
function endWithCodex(state: CodexLineState, live: LiveCodex): void {
  for (const agent of live.agents.keys()) {
    endTurnSteps(state, live, { agent, isStopped: true });
  }
  withdrawAsks(state);
  for (const [requestId, pending] of [...state.pendingMcp]) {
    giveUpMcpCall(state, requestId, pending);
  }
  live.drawer.close();
}

/**
 * Lets go of a dead `codex app-server`: fails its running turn, refuses its open approvals and MCP calls,
 * forgets the live thread, and always closes the connection so no child process is leaked. One that ended while it was
 * still being started leaves only what it asked.
 */
function detachDeadCodexSession(state: CodexState, connection: CodexConnection): void {
  try {
    if (state.live?.connection !== connection) {
      withdrawAsksOf(state, connection);
      return;
    }
    endTurnAsLost(state, "codex app-server exited");
    if (state.isClosed) {
      return;
    }
    endWithCodex(state, state.live);
    state.live = undefined;
    state.lastUsage = EMPTY_USAGE;
    state.preCompactionTokens = undefined;
  } finally {
    connection.close();
  }
}

export { detachDeadCodexSession, endWithCodex, forwardSdkToDesktop, settlePendingMcp };
