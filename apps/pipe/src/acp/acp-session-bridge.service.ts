import type {
  AcpAnswer,
  AcpMcpServer,
  JsonRecord,
  ParsedMcpServers,
  SdkBridgeHandle,
  SdkMcpManifest,
} from "./acp.types.ts";
import { servedToolsOf } from "./acp-context-usage.policy.ts";
import { controlCancelRequest, mcpMessageRequest } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { gatewayModelsNoteForServer, gatewayModelsNoteOf } from "./acp-gateway-models.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { acpMcpServerRecordsOf, acpMcpServersOf } from "./acp-mcp.policy.ts";
import {
  bindExternalHttpTargets,
  externalHttpTargetAt,
  externalHttpTargetsOf,
} from "./acp-mcp-external.policy.ts";
import { unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import {
  handleOwnedScheduleMcp,
  OWNED_SCHEDULE_SERVER,
  ownedScheduleManifest,
  ownedScheduleServerOf,
} from "./acp-owned-schedule-mcp.service.ts";
import { type AcpSessionState, storeManifests } from "./acp-session-mcp.service.ts";
import { approveStartPlace } from "./acp-start-session-approval.service.ts";

/*
 * Loopback SDK MCP bridge lifecycle and request forwarding for `seatd-pipe --acp`: starts the single-flight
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
  const timer = setTimeout((): void => {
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
  }, timeoutMs);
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
    if (pending.timer !== undefined) {
      clearTimeout(pending.timer);
    }
    pending.deferred.resolve(undefined);
  }
  state.pendingMcpCalls.clear();
}

/** Listings and proxy sessions belong to one agy process, even if it never opened. */
function resetAcpMcp(state: AcpSessionState): void {
  settlePendingMcpCalls(state);
  state.relayedListings.clear();
  state.externalHttpTargets = undefined;
  state.previousExternalHttpTargets = undefined;
  state.bridge?.resetSessions?.();
}

async function ensureGatewayModelsNote(state: AcpSessionState): Promise<void> {
  if (state.hasLoadedGatewayModels) {
    return;
  }
  if (state.deps.listGatewayModels === undefined) {
    state.hasLoadedGatewayModels = true;
    return;
  }
  try {
    const ids = await state.deps.listGatewayModels();
    const note = gatewayModelsNoteOf(ids);
    if (note !== undefined) {
      state.gatewayModelsNote = note;
      state.hasLoadedGatewayModels = true;
    }
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: could not list gateway models: ${describeError(error)}`);
  }
}

async function openSdkBridgeOnce(state: AcpSessionState): Promise<SdkBridgeHandle | undefined> {
  await ensureGatewayModelsNote(state);
  if (state.isClosed) {
    return undefined;
  }
  const bridge = await state.deps.startSdkBridge({
    hostSessionId: state.deps.hostSessionId,
    approveCall: (serverName: string, message: JsonRecord, options: { readonly signal: AbortSignal }) =>
      approveStartPlace(state, { serverName, message, signal: options.signal }),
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
    extraInstructionsOf: (serverName: string) =>
      gatewayModelsNoteForServer(serverName, state.gatewayModelsNote),
    share: state.deps.mcpShare,
    onToolsListed: (serverName: string, toolsListResult: JsonRecord): void => {
      const tools = servedToolsOf(serverName, toolsListResult);
      state.relayedListings.set(serverName, { at: state.deps.now(), tools });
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
  if (mcpCall.timer !== undefined) {
    clearTimeout(mcpCall.timer);
  }
  if (stringField(response, "subtype") === "success") {
    mcpCall.deferred.resolve(recordField(recordField(response, "response"), "mcp_response"));
    return;
  }
  const message = stringField(response, "error") ?? "Desktop MCP call failed";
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

function restoreManifests(
  target: Map<string, SdkMcpManifest>,
  snapshot: ReadonlyMap<string, SdkMcpManifest>,
): void {
  target.clear();
  for (const [name, manifest] of snapshot.entries()) {
    target.set(name, manifest);
  }
}

async function resolveAcpServers(
  state: AcpSessionState,
  parsed: ParsedMcpServers,
): Promise<readonly AcpMcpServer[]> {
  storeManifests(state, parsed.manifests);
  const targets = externalHttpTargetsOf(parsed, state.deps.mcpShare, state.ownMcpServers);
  // Only a same-process resume can reuse route identities.
  state.externalHttpTargets = bindExternalHttpTargets(
    targets,
    state.previousExternalHttpTargets,
    state.deps.uuid,
  );
  if (parsed.sdkNames.length > 0 || targets.size > 0 || state.ownedSchedules !== undefined) {
    if (state.bridge === undefined) {
      await ensureSdkBridge(state);
    } else if (!state.hasLoadedGatewayModels) {
      await ensureGatewayModelsNote(state);
    }
  }
  const servers = acpMcpServersOf(parsed, state.bridge, state.deps.mcpShare, state.externalHttpTargets);
  const owned = ownedScheduleServerOf(state);
  if (owned !== undefined) {
    return [...servers.filter((server) => server.name !== OWNED_SCHEDULE_SERVER), owned];
  }
  return servers;
}

async function refreshMcpOnResume(
  state: AcpSessionState,
  live: LiveSession,
  parsed: ParsedMcpServers,
): Promise<AcpAnswer["kind"]> {
  const previousManifests = new Map(state.sdkManifests);
  const previousTargets = state.externalHttpTargets;
  state.previousExternalHttpTargets = previousTargets;
  let isApplied = false;
  try {
    const acpServers = await resolveAcpServers(state, parsed);
    const at = state.deps.now();
    // A resume only supplies server registrations: an append would duplicate the original system prompt.
    const updated = await live.connection.request("session/resume", {
      sessionId: live.acpSessionId,
      cwd: state.deps.cwd,
      mcpServers: acpMcpServerRecordsOf(acpServers),
    });
    if (updated.kind === "result") {
      isApplied = true;
      // Same-process resume keeps existing connections; a new HTTP route has to connect again.
      const watch = unwaitedWatchOf(at);
      for (const { name } of acpServers) {
        if (
          !live.mcpWatches.has(name) ||
          previousTargets?.get(name) !== state.externalHttpTargets?.get(name)
        ) {
          live.mcpWatches.set(name, watch);
        }
      }
    }
    return updated.kind;
  } finally {
    if (!isApplied) {
      restoreManifests(state.sdkManifests, previousManifests);
      state.externalHttpTargets = previousTargets;
    }
    state.previousExternalHttpTargets = undefined;
    state.bridge?.retainExternalHttp?.(
      new Set(Array.from(state.externalHttpTargets?.values() ?? [], ({ target }) => target)),
    );
  }
}

export {
  closeSdkBridge,
  refreshMcpOnResume,
  resetAcpMcp,
  resolveAcpServers,
  settleMcpResponse,
  settlePendingMcpCalls,
};
