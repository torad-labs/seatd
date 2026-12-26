import type { JsonRecord } from "../acp/acp.types.ts";
import { cardOutcomeOf } from "../acp/acp-card-decision.policy.ts";
import { contextUsageResponse } from "../acp/acp-context-usage.policy.ts";
import { initializedResponse, mcpStatusResponse } from "../acp/acp-control-frames.policy.ts";
import { gatewayModelsNoteOf } from "../acp/acp-gateway-models.policy.ts";
import { desktopGuidanceOf } from "../acp/acp-guidance.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { leftOutServerLines, parseInitializeMcpRequest } from "../acp/acp-mcp.policy.ts";
import type { CodexAsked, CodexState } from "./codex.types.ts";
import { JSON_RPC_INTERNAL_ERROR, settleApproval } from "./codex-events.service.ts";
import { codexMcpRowsOf } from "./codex-mcp-servers.policy.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { desktopCodexModelOf } from "./codex-protocol.policy.ts";
import { settleRestartQuestion } from "./codex-restart.service.ts";
import { takeCodexMcpServers } from "./codex-session-servers.service.ts";
import { codexContextInputOf } from "./codex-usage.policy.ts";

/*
 * The control plane of `seatd-pipe --codex` that is not one request's own handler: `initialize`
 * (with `sdkMcpServers` and `appendSystemPrompt`), the session's reads, and Desktop's `control_response` to a question
 * the session asked. Which request runs which handler, and when, is `codex-request-dispatch.service.ts`.
 */

function handleCodexControlResponse(state: CodexState, line: JsonRecord): void {
  const response = recordField(line, "response");
  const requestId = stringField(response, "request_id");
  if (response === undefined || requestId === undefined) {
    return;
  }
  const approval = state.pendingApprovals.get(requestId);
  if (approval !== undefined) {
    settleApproval(state, requestId, cardOutcomeOf(response, approval, "other"));
    return;
  }
  const { restartQuestion } = state;
  if (requestId === restartQuestion?.requestId) {
    settleRestartQuestion(state, restartQuestion, response);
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
  state.deps.writeLine(mcpStatusResponse(requestId, codexMcpRowsOf(state)));
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function handleInitializeCodex(state: CodexState, { requestId, request }: CodexAsked): Promise<void> {
  const parsed = parseInitializeMcpRequest(request);
  // An `initialize` answer has no place for these.
  for (const line of leftOutServerLines("Desktop", parsed)) {
    state.deps.log(line);
  }
  if (state.gatewayModelsNote === undefined && state.deps.listGatewayModels !== undefined) {
    const ids = await state.deps.listGatewayModels().catch((error: unknown) => {
      state.deps.log(`seatd-pipe --codex: failed to list gateway models: ${describeError(error)}`);
      return [];
    });
    state.gatewayModelsNote = gatewayModelsNoteOf(ids);
  }
  if (state.live === undefined) {
    state.desktopGuidance = desktopGuidanceOf(request);
    takeCodexMcpServers(state, parsed);
  }
  const live = await ensureLiveCodex(state);
  state.deps.writeLine(
    initializedResponse(requestId, {
      commands: [],
      roster: live?.roster,
      prefix: state.deps.prefix,
      hasAppliedMcp: state.openedMcp.size > 0,
      version: state.deps.launch.version,
      permissionMode: state.permissionMode,
      pid: state.deps.pid,
      formatModelId: (id: string) => desktopCodexModelOf(id, state.deps.prefix),
    }),
  );
  state.hasAnsweredInitialize = true;
}

export { handleCodexControlResponse, handleInitializeCodex, writeCodexContext, writeCodexMcpStatus };
