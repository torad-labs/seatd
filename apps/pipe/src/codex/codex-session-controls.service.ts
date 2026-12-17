import type { JsonRecord } from "../acp/acp.types.ts";
import { contextUsageResponse } from "../acp/acp-context-usage.policy.ts";
import { initializedResponse, mcpStatusResponse } from "../acp/acp-control-frames.policy.ts";
import { gatewayModelsNoteOf } from "../acp/acp-gateway-models.policy.ts";
import { codexDeveloperInstructionsOf, desktopGuidanceOf } from "../acp/acp-guidance.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { parseInitializeMcpRequest } from "../acp/acp-mcp.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { dropApprovals, JSON_RPC_INTERNAL_ERROR } from "./codex-events.service.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { desktopCodexModelOf } from "./codex-protocol.policy.ts";
import { codexContextInputOf } from "./codex-usage.policy.ts";

/*
 * The control plane of `seatd-pipe --codex` that is not one request's own handler: stopping Codex's turn, `initialize`
 * (with `sdkMcpServers` and `appendSystemPrompt`), the session's reads, and Desktop's `control_response` to a question
 * the session asked. Which request runs which handler, and when, is `codex-request-dispatch.service.ts`.
 */

function requestCodexInterrupt(state: CodexState): void {
  if (state.live === undefined || state.activeTurnDone === undefined) {
    return;
  }
  if (state.activeTurnId === undefined) {
    state.isInterruptAsked = true;
    return;
  }
  state.isInterruptAsked = false;
  const turnId = state.activeTurnId.value;
  void state.live.connection
    .request("turn/interrupt", {
      threadId: state.live.threadId,
      turnId,
    })
    .then(
      (answer) => {
        if (answer.kind === "refused") {
          state.deps.log(
            `seatd-pipe --codex: turn/interrupt for ${turnId} refused (${answer.code}): ${answer.message}`,
          );
        } else if (answer.kind === "ended" && !state.isClosed) {
          state.deps.log(`seatd-pipe --codex: turn/interrupt for ${turnId} ended before reply`);
        }
      },
      (error: unknown) => {
        state.deps.log(`seatd-pipe --codex: turn/interrupt request failed: ${describeError(error)}`);
      },
    );
}

function interruptCodexTurn(state: CodexState): void {
  dropApprovals(state);
  requestCodexInterrupt(state);
}

/**
 * The stop waiting messages sent now owe the person's message being given to Codex, sent once Codex has named that
 * message's own turn; until then each stays owed by the message it was pressed for, which can still take it back.
 */
function sendOwedStop(state: CodexState): void {
  const { inFlight } = state;
  if (inFlight?.stage !== "turn" || state.activeTurnId === undefined || inFlight.sentNowAhead.size === 0) {
    return;
  }
  inFlight.sentNowAhead.clear();
  interruptCodexTurn(state);
}

function handleCodexControlResponse(state: CodexState, line: JsonRecord): void {
  const response = recordField(line, "response");
  const requestId = stringField(response, "request_id");
  if (response === undefined || requestId === undefined) {
    return;
  }
  const approvalRpcId = state.pendingApprovals.get(requestId);
  if (approvalRpcId !== undefined) {
    state.pendingApprovals.delete(requestId);
    const body = recordField(response, "response");
    const isAllowed =
      stringField(response, "subtype") === "success" && stringField(body, "behavior") === "allow";
    let decision = "decline";
    if (isAllowed) {
      decision = "accept";
    }
    state.live?.connection.respond(approvalRpcId, { decision });
    return;
  }
  const mcp = state.pendingMcp.get(requestId);
  if (mcp === undefined) {
    return;
  }
  state.pendingMcp.delete(requestId);
  if (mcp.timer !== undefined) {
    clearTimeout(mcp.timer);
  }
  if (stringField(response, "subtype") === "success") {
    mcp.deferred.resolve(recordField(recordField(response, "response"), "mcp_response"));
    return;
  }
  const message = stringField(response, "error") ?? "Desktop MCP call failed";
  if (mcp.rpcId !== undefined) {
    mcp.deferred.resolve({
      jsonrpc: "2.0",
      id: mcp.rpcId,
      error: { code: JSON_RPC_INTERNAL_ERROR, message },
    });
    return;
  }
  mcp.deferred.resolve(undefined);
}

function writeCodexContext(state: CodexState, { requestId }: CodexAsked): void {
  const input = codexContextInputOf({
    usage: state.lastUsage,
    window: state.contextWindow,
    model: state.currentModel,
  });
  state.deps.writeLine(contextUsageResponse(requestId, input));
}

function writeCodexMcpStatus(state: CodexState, { requestId }: CodexAsked): void {
  state.deps.writeLine(mcpStatusResponse(requestId, state.appliedMcp));
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function handleInitializeCodex(state: CodexState, { requestId, request }: CodexAsked): Promise<void> {
  const parsed = parseInitializeMcpRequest(request);
  if (state.gatewayModelsNote === undefined && state.deps.listGatewayModels !== undefined) {
    const ids = await state.deps.listGatewayModels().catch((error: unknown) => {
      state.deps.log(`seatd-pipe --codex: failed to list gateway models: ${describeError(error)}`);
      return [];
    });
    state.gatewayModelsNote = gatewayModelsNoteOf(ids);
  }
  const instructions = codexDeveloperInstructionsOf({
    desktopGuidance: desktopGuidanceOf(request),
    sdkServerNames: parsed.sdkNames,
    gatewayModelsNote: state.gatewayModelsNote,
  });
  if (instructions !== undefined && state.live === undefined) {
    state.pendingGuidance = instructions;
  }
  const live = await ensureLiveCodex(state, parsed);
  state.deps.writeLine(
    initializedResponse(requestId, {
      commands: [],
      roster: live?.roster,
      prefix: state.deps.prefix,
      hasAppliedMcp: state.appliedMcp.length > 0,
      version: state.deps.launch.version,
      permissionMode: state.permissionMode,
      pid: state.deps.pid,
      formatModelId: (id: string) => desktopCodexModelOf(id, state.deps.prefix),
    }),
  );
  state.hasAnsweredInitialize = true;
}

export {
  handleCodexControlResponse,
  handleInitializeCodex,
  interruptCodexTurn,
  requestCodexInterrupt,
  sendOwedStop,
  writeCodexContext,
  writeCodexMcpStatus,
};
