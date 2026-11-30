import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import {
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";
import { rearmServerWatch } from "./acp-mcp-readback.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { type AcpSessionState, refreshMcpOnResume, storeManifests } from "./acp-session-mcp.service.ts";

/*
 * Serialized live MCP server updates (`mcp_set_servers` / `set_mcp_servers` and `mcp_reconnect`) for
 * `seatd-pipe --acp`, including re-reading `agy`'s own MCP config and extending reconnect watches.
 */

function enqueueMcpMutation(state: AcpSessionState, work: () => Promise<void>): Promise<void> {
  const next = state.mcpRefreshChain.then(work, work);
  state.mcpRefreshChain = next.catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: MCP server update failed: ${describeError(error)}`);
  });
  return next;
}

async function refreshOwnMcpServers(state: AcpSessionState): Promise<void> {
  if (state.deps.readOwnMcpServers === undefined) {
    return;
  }
  const reloaded = await state.deps.readOwnMcpServers().catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not reload agy MCP config: ${describeError(error)}`);
  });
  if (reloaded !== undefined) {
    state.ownMcpServers = reloaded;
  }
}

function pruneRemovedManifests(state: AcpSessionState, nextSdkNames: readonly string[]): void {
  const retained = new Set(nextSdkNames);
  for (const name of [...state.sdkManifests.keys()]) {
    if (!retained.has(name)) {
      state.sdkManifests.delete(name);
    }
  }
}

function handleSetMcpServersControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  return enqueueMcpMutation(state, async (): Promise<void> => {
    await refreshOwnMcpServers(state);
    if (state.isClosed) {
      return;
    }
    const parsed = withLaunchMcpConfigs(
      parseInitializeMcpRequest(request),
      state.deps.launch.mcpConfigs,
      state.ownMcpServers,
    );
    const previous = new Set(state.appliedMcp.map((entry) => entry.name));
    const nextNames = new Set(parsed.allNames);
    const added = parsed.allNames.filter((name) => !previous.has(name));
    const removed = [...previous].filter((name) => !nextNames.has(name));
    const { live } = state;
    if (live === undefined) {
      pruneRemovedManifests(state, parsed.sdkNames);
      storeManifests(state, parsed.manifests);
      state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
      state.lastParsedMcp = parsed;
      state.deps.writeLine(controlOk(requestId, { added, removed, errors: {} }));
      return;
    }
    pruneRemovedManifests(state, parsed.sdkNames);
    if (!(await refreshMcpOnResume(state, live, parsed))) {
      if (!state.isClosed) {
        state.deps.writeLine(controlError(requestId, "agy refused updated MCP servers"));
      }
      return;
    }
    if (state.isClosed) {
      return;
    }
    state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
    state.lastParsedMcp = parsed;
    live.drawer.setMcpServerNames(sessionCardServerNamesOf(parsed, state.ownMcpServers));
    state.deps.writeLine(controlOk(requestId, { added, removed, errors: {} }));
  });
}

async function reconnectLiveMcp(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly requestId: string; readonly serverName: string | undefined },
): Promise<boolean> {
  // The server's manifest stays until Desktop gives a new one: a running agy answers the resume at once and never
  // lists the server again, so its tools and serverInfo are still what it holds.
  live.drawer.setMcpServerNames(sessionCardServerNamesOf(state.lastParsedMcp, state.ownMcpServers));
  if (!(await refreshMcpOnResume(state, live, state.lastParsedMcp))) {
    if (!state.isClosed) {
      state.deps.writeLine(controlError(options.requestId, "agy refused MCP reconnect"));
    }
    return false;
  }
  if (options.serverName !== undefined && live.mcpWatches.has(options.serverName)) {
    rearmServerWatch(live.mcpWatches, options.serverName, state.deps.now());
  }
  return true;
}

function handleMcpReconnectControl(
  state: AcpSessionState,
  requestId: string,
  request?: JsonRecord,
): Promise<void> {
  return enqueueMcpMutation(state, async (): Promise<void> => {
    await refreshOwnMcpServers(state);
    if (state.isClosed) {
      return;
    }
    const { live } = state;
    if (live !== undefined) {
      const didReconnect = await reconnectLiveMcp(state, live, {
        requestId,
        serverName: stringField(request, "serverName"),
      });
      if (!didReconnect) {
        return;
      }
    }
    if (!state.isClosed) {
      state.deps.writeLine(controlOk(requestId));
    }
  });
}

export { enqueueMcpMutation, handleMcpReconnectControl, handleSetMcpServersControl };
