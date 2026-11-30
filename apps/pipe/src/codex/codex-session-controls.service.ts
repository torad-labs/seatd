import type { JsonRecord } from "../acp/acp.types.ts";
import { contextUsageResponse } from "../acp/acp-context-usage.policy.ts";
import {
  controlError,
  controlOk,
  initializedResponse,
  mcpStatusResponse,
} from "../acp/acp-control-frames.policy.ts";
import { binaryVersionResponse, sessionUsageResponse } from "../acp/acp-frames.policy.ts";
import { gatewayModelsNoteOf } from "../acp/acp-gateway-models.policy.ts";
import { codexDeveloperInstructionsOf, desktopGuidanceOf } from "../acp/acp-guidance.policy.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { parseInitializeMcpRequest } from "../acp/acp-mcp.policy.ts";
import type { CodexState } from "./codex.types.ts";
import { dropApprovals, JSON_RPC_INTERNAL_ERROR } from "./codex-events.service.ts";
import { ensureLiveCodex } from "./codex-open.service.ts";
import { desktopCodexModelOf } from "./codex-protocol.policy.ts";
import {
  applyCodexModelOrFlags,
  cancelQueuedCodexMessage,
  handleCodexDesktopCommand,
  handleTaskImmediateControl,
} from "./codex-session-commands.service.ts";
import { codexContextInputOf } from "./codex-usage.policy.ts";

/*
 * Control-plane dispatch for `seatd-pipe --codex`: `initialize` (with `sdkMcpServers` and `appendSystemPrompt`),
 * immediate status/interrupt/model/permission controls, queued Desktop commands, and incoming `control_response`.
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
  const turnId = state.activeTurnId;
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

function writeCodexContext(state: CodexState, requestId: string): void {
  const input = codexContextInputOf({
    usage: state.lastUsage,
    window: state.contextWindow,
    model: state.currentModel,
  });
  state.deps.writeLine(contextUsageResponse(requestId, input));
}

function handleStatusImmediateCodex(state: CodexState, requestId: string, request: JsonRecord): boolean {
  const subtype = stringField(request, "subtype");
  if (subtype === "get_binary_version") {
    state.deps.writeLine(binaryVersionResponse(requestId, state.deps.launch.version));
    return true;
  }
  if (subtype === "get_usage") {
    state.deps.writeLine(
      sessionUsageResponse(requestId, {
        usage: state.lastUsage,
        model: state.currentModel,
        contextWindow: state.contextWindow,
      }),
    );
    return true;
  }
  const canAnswerPostInit =
    state.hasAnsweredInitialize && !state.queued.some((entry) => entry.kind === "control");
  if (!canAnswerPostInit) {
    return false;
  }
  if (subtype === "get_context_usage") {
    writeCodexContext(state, requestId);
    return true;
  }
  if (subtype === "mcp_status") {
    state.deps.writeLine(mcpStatusResponse(requestId, state.appliedMcp));
    return true;
  }
  return applyCodexModelOrFlags(state, requestId, { subtype, request });
}

function handleImmediateCodexControl(state: CodexState, requestId: string, request: JsonRecord): boolean {
  if (handleStatusImmediateCodex(state, requestId, request)) {
    return true;
  }
  const subtype = stringField(request, "subtype");
  if (subtype === "interrupt") {
    interruptCodexTurn(state);
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  if (subtype === "cancel_async_message") {
    cancelQueuedCodexMessage(state, requestId, request);
    return true;
  }
  if (handleTaskImmediateControl(state, requestId, { subtype, request })) {
    return true;
  }
  if (subtype === "set_permission_mode") {
    const mode = stringField(request, "mode");
    if (mode === undefined || mode.length === 0) {
      state.deps.writeLine(controlError(requestId, "set_permission_mode: mode must be a string"));
      return true;
    }
    state.permissionMode = mode;
    state.deps.writeLine(controlOk(requestId));
    return true;
  }
  return false;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function handleInitializeCodex(
  state: CodexState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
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

async function handleQueuedCodexControl(
  state: CodexState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  const subtype = stringField(request, "subtype");
  if (subtype === "initialize") {
    await handleInitializeCodex(state, requestId, request);
    return;
  }
  if (applyCodexModelOrFlags(state, requestId, { subtype, request })) {
    return;
  }
  if (subtype === "mcp_status") {
    state.deps.writeLine(mcpStatusResponse(requestId, state.appliedMcp));
    return;
  }
  if (subtype === "get_context_usage") {
    writeCodexContext(state, requestId);
    return;
  }
  await handleCodexDesktopCommand(state, requestId, request);
}

export {
  handleCodexControlResponse,
  handleImmediateCodexControl,
  handleQueuedCodexControl,
  interruptCodexTurn,
  requestCodexInterrupt,
};
