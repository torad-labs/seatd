import type {
  AcpMcpServer,
  JsonRecord,
  ParsedMcpServers,
  RemoteMcpServer,
  SdkBridgeHandle,
} from "./acp.types.ts";
import { approveRefusedCall } from "./acp-change-approval.service.ts";
import { controlCancelRequest, mcpMessageRequest } from "./acp-control-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { agyMcpServersOf } from "./acp-mcp.policy.ts";
import { observeAppCall } from "./acp-mcp-app-route.service.ts";
import {
  bindExternalHttpTargets,
  externalHttpTargetAt,
  externalHttpTargetsOf,
} from "./acp-mcp-external.policy.ts";
import { noteToolsListed } from "./acp-mcp-listing.service.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import {
  handleOwnedScheduleMcp,
  OWNED_SCHEDULE_SERVER,
  ownedScheduleManifest,
  ownedScheduleServerOf,
} from "./acp-owned-schedule-mcp.service.ts";
import type { ListedPage } from "./acp-sdk-bridge.types.ts";
import { type AcpSessionState, storeManifests } from "./acp-session-mcp.service.ts";
import { approveStartPlace } from "./acp-start-session-approval.service.ts";
import { timerOf } from "./acp-timer.service.ts";

/*
 * Loopback SDK MCP bridge lifecycle and request forwarding for `seatd-pipe --agy`: starts the single-flight
 * loopback HTTP server, fetches gateway model IDs with retry on transient misses, forwards `mcp_message` calls
 * to Desktop with bounded timeouts, and settles pending calls on response, expiry or teardown.
 */

const JSON_RPC_INTERNAL_ERROR = -32_603;
const DEFAULT_MCP_CALL_TIMEOUT_MS = 120_000;

function forwardSdkMessage(
  state: AcpSessionState,
  serverName: string,
  message: JsonRecord,
): Promise<JsonRecord | undefined> {
  if (state.isClosed) {
    return Promise.resolve(undefined);
  }
  if (state.isTurnRunning) {
    state.hasTurnDrawnOutput = true;
  }
  const requestId = state.deps.uuid();
  const deferred = Promise.withResolvers<JsonRecord | undefined>();
  const timeoutMs = state.deps.mcpCallTimeoutMs ?? DEFAULT_MCP_CALL_TIMEOUT_MS;
  const timer = timerOf(state.deps).after(timeoutMs, (): void => {
    const pending = state.pendingMcpCalls.get(requestId);
    if (pending === undefined) {
      return;
    }
    state.pendingMcpCalls.delete(requestId);
    if (!state.isClosed) {
      state.deps.writeLine(controlCancelRequest(requestId));
    }
    const timeoutMessage = `Desktop MCP call to ${serverName} timed out after ${timeoutMs}ms`;
    state.deps.log(`seatd-pipe: ${timeoutMessage}`);
    if (pending.rpcId !== undefined) {
      pending.deferred.resolve({
        jsonrpc: "2.0",
        id: pending.rpcId,
        error: { code: JSON_RPC_INTERNAL_ERROR, message: timeoutMessage },
      });
      return;
    }
    pending.deferred.resolve(undefined);
  });
  state.pendingMcpCalls.set(requestId, { rpcId: message.id, deferred, timer });
  state.deps.writeLine(mcpMessageRequest(requestId, { serverName, message }));
  return deferred.promise;
}

/** Closes and clears the session's loopback SDK MCP bridge if one is open. */
function closeSdkBridge(state: AcpSessionState): void {
  state.bridge?.close();
  state.bridge = undefined;
}

/** Answers every SDK MCP call still waiting on Desktop with nothing, so the bridge never holds one open. */
function settlePendingMcpCalls(state: AcpSessionState): void {
  for (const pending of state.pendingMcpCalls.values()) {
    pending.timer?.();
    pending.deferred.resolve(undefined);
  }
  state.pendingMcpCalls.clear();
}

/** Listings and proxy sessions belong to one agy process, even if it never opened. */
function resetAgyMcp(state: AcpSessionState): void {
  settlePendingMcpCalls(state);
  state.relayedListings.clear();
  state.relayedInitializes.clear();
  state.handedServers = [];
  state.externalHttpTargets = undefined;
  state.previousExternalHttpTargets = undefined;
  state.bridge?.resetSessions?.();
}

async function openSdkBridgeOnce(state: AcpSessionState): Promise<SdkBridgeHandle | undefined> {
  const bridge = await state.deps.startSdkBridge({
    hostSessionId: state.deps.hostSessionId,
    approveCall: (serverName: string, message: JsonRecord, options: { readonly signal: AbortSignal }) =>
      approveStartPlace(state, { serverName, message, signal: options.signal }),
    observeAppCall: (
      name: string,
      rpc: JsonRecord,
      options?: { target: RemoteMcpServer },
    ): ((reply: JsonRecord) => void) | undefined =>
      observeAppCall(state, { name, rpc, target: options?.target }),
    isIntendedServer: (serverName: string): boolean => state.sdkManifests.has(serverName),
    onApprovalRefusal: (serverName: string, message: JsonRecord, options: { readonly signal: AbortSignal }) =>
      approveRefusedCall(state, { serverName, message, signal: options.signal }),
    forward: (serverName: string, message: JsonRecord) => {
      if (serverName === OWNED_SCHEDULE_SERVER && state.ownedSchedules !== undefined) {
        return Promise.resolve(handleOwnedScheduleMcp(state, message));
      }
      return forwardSdkMessage(state, serverName, message);
    },
    manifestOf: (serverName: string) => {
      if (serverName === OWNED_SCHEDULE_SERVER && state.ownedSchedules !== undefined) {
        return ownedScheduleManifest;
      }
      return state.sdkManifests.get(serverName);
    },
    externalHttpOf: (serverName: string, routeId: string) =>
      externalHttpTargetAt(state.externalHttpTargets, serverName, routeId) ??
      externalHttpTargetAt(state.previousExternalHttpTargets, serverName, routeId),
    get share(): McpShare {
      return state.mcpShare;
    },
    onInitialized: (serverName: string, initializeResult: JsonRecord): void => {
      state.relayedInitializes.set(serverName, initializeResult);
    },
    onToolsListed: (serverName: string, listed: ListedPage): void => {
      noteToolsListed(state, serverName, listed);
    },
    log: (line: string): void => state.deps.log(line),
  });
  if (state.isClosed) {
    bridge.close();
    return undefined;
  }
  state.bridge = bridge;
  return bridge;
}

async function ensureSdkBridge(state: AcpSessionState): Promise<SdkBridgeHandle | undefined> {
  if (state.isClosed) {
    return undefined;
  }
  if (state.bridge !== undefined) {
    return state.bridge;
  }
  if (state.bridgeOpening !== undefined) {
    return await state.bridgeOpening;
  }
  const opening = openSdkBridgeOnce(state);
  state.bridgeOpening = opening;
  try {
    return await opening;
  } finally {
    if (state.bridgeOpening === opening) {
      state.bridgeOpening = undefined;
    }
  }
}

function settleMcpResponse(state: AcpSessionState, requestId: string, response: JsonRecord): void {
  const mcpCall = state.pendingMcpCalls.get(requestId);
  if (mcpCall === undefined) {
    return;
  }
  state.pendingMcpCalls.delete(requestId);
  mcpCall.timer?.();
  let message = stringField(response, "error") ?? "Desktop MCP call failed";
  if (stringField(response, "subtype") === "success") {
    const reply = recordField(recordField(response, "response"), "mcp_response");
    if (
      reply !== undefined &&
      reply.id === mcpCall.rpcId &&
      (reply.result !== undefined || reply.error !== undefined)
    ) {
      mcpCall.deferred.resolve(reply);
      return;
    }
    message = "Desktop returned an unmatched or incomplete MCP response";
  }
  if (mcpCall.rpcId !== undefined) {
    mcpCall.deferred.resolve({
      jsonrpc: "2.0",
      id: mcpCall.rpcId,
      error: { code: JSON_RPC_INTERNAL_ERROR, message },
    });
    return;
  }
  mcpCall.deferred.resolve(undefined);
}

/** Every server the session hands the agent for `parsed`, whichever road each then takes. */
async function resolveAgyServers(
  state: AcpSessionState,
  parsed: ParsedMcpServers,
): Promise<readonly AcpMcpServer[]> {
  storeManifests(state, parsed.manifests);
  const targets = externalHttpTargetsOf(parsed, state.mcpShare, state.ownMcpServers);
  // Only a same-process resume can reuse route identities.
  state.externalHttpTargets = bindExternalHttpTargets(
    targets,
    state.previousExternalHttpTargets,
    state.deps.uuid,
  );
  if (parsed.sdkNames.length > 0 || targets.size > 0 || state.ownedSchedules !== undefined) {
    await ensureSdkBridge(state);
  }
  const servers = agyMcpServersOf(parsed, state.bridge, state.mcpShare, state.externalHttpTargets);
  const owned = ownedScheduleServerOf(state);
  if (owned !== undefined) {
    return [...servers.filter((server) => server.name !== OWNED_SCHEDULE_SERVER), owned];
  }
  return servers;
}

export {
  closeSdkBridge,
  forwardSdkMessage,
  resetAgyMcp,
  resolveAgyServers,
  settleMcpResponse,
  settlePendingMcpCalls,
};
