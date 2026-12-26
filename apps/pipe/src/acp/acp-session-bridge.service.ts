import type {
  AcpMcpServer,
  JsonRecord,
  ParsedMcpServers,
  RemoteMcpServer,
  SdkBridgeHandle,
} from "./acp.types.ts";
import { approveRefusedCall } from "./acp-change-approval.service.ts";
import { agyMcpServersOf } from "./acp-mcp.policy.ts";
import { observeAppCall } from "./acp-mcp-app-route.service.ts";
import {
  bindExternalHttpTargets,
  externalHttpTargetAt,
  externalHttpTargetsOf,
} from "./acp-mcp-external.policy.ts";
import { forwardSdkMessage, settlePendingMcpCalls } from "./acp-mcp-forward.service.ts";
import { noteToolsListed } from "./acp-mcp-listing.service.ts";
import {
  handleOwnedScheduleMcp,
  OWNED_SCHEDULE_SERVER,
  ownedScheduleManifest,
  ownedScheduleServerOf,
} from "./acp-owned-schedule-mcp.service.ts";
import type { ListedPage } from "./acp-sdk-bridge.types.ts";
import { type AcpSessionState, storeManifests } from "./acp-session-mcp.service.ts";
import { approveStartPlace } from "./acp-start-session-approval.service.ts";

/*
 * Loopback SDK MCP bridge lifecycle and request forwarding for `seatd-pipe --agy`: starts the single-flight
 * loopback HTTP server, fetches gateway model IDs with retry on transient misses, and hands each call `agy` makes to
 * Desktop (`acp-mcp-forward.service.ts`) or to the session's own schedules.
 */

/** Closes and clears the session's loopback SDK MCP bridge if one is open. */
function closeSdkBridge(state: AcpSessionState): void {
  state.bridge?.close();
  state.bridge = undefined;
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
    forward: (serverName: string, message: JsonRecord, options?: { readonly signal: AbortSignal }) => {
      if (serverName === OWNED_SCHEDULE_SERVER && state.ownedSchedules !== undefined) {
        return Promise.resolve(handleOwnedScheduleMcp(state, message));
      }
      return forwardSdkMessage(state, { serverName, message, signal: options?.signal });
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
    share: state.deps.mcpShare,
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

/** Every server the session hands the agent for `parsed`, whichever road each then takes. */
async function resolveAgyServers(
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
    await ensureSdkBridge(state);
  }
  const servers = agyMcpServersOf(parsed, state.bridge, state.deps.mcpShare, state.externalHttpTargets);
  const owned = ownedScheduleServerOf(state);
  if (owned !== undefined) {
    return [...servers.filter((server) => server.name !== OWNED_SCHEDULE_SERVER), owned];
  }
  return servers;
}

export { closeSdkBridge, resetAgyMcp, resolveAgyServers };
