import type { JsonRecord, ParsedMcpServers } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import {
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";
import { rearmServerWatch } from "./acp-mcp-readback.service.ts";
import { refreshMcpOnResume } from "./acp-mcp-resume.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { type AcpSessionState, storeManifests } from "./acp-session-mcp.service.ts";

/*
 * Serialized live MCP server updates (`mcp_set_servers` and `mcp_reconnect`) for
 * `seatd-pipe --acp`, including re-reading `agy`'s own MCP config and extending reconnect watches.
 */

function enqueueMcpMutation<T>(state: AcpSessionState, work: () => Promise<T>): Promise<T> {
  const next = state.mcpRefreshChain.then(work, work);
  state.mcpRefreshChain = next.then(
    (): void => undefined,
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: MCP server update failed: ${describeError(error)}`);
    },
  );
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
  // agy retains the connection across removal, not permission to reuse its app list.
  for (const [name, listing] of state.relayedListings) {
    if (!retained.has(name)) {
      state.relayedListings.set(name, { at: listing.at, toolsListResult: {} });
    }
  }
  for (const name of [...state.sdkManifests.keys()]) {
    if (!retained.has(name)) {
      state.sdkManifests.delete(name);
    }
  }
}

function persistUpdatedMcpState(state: AcpSessionState, parsed: ParsedMcpServers): void {
  pruneRemovedManifests(state, parsed.sdkNames);
  storeManifests(state, parsed.manifests);
  state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
  state.lastParsedMcp = parsed;
}

interface PendingMcpRevival {
  readonly parsed: ParsedMcpServers;
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

async function finishSetMcpRevival(
  state: AcpSessionState,
  requestId: string,
  revival: PendingMcpRevival,
): Promise<void> {
  const revived = await state.ensureLive(revival.parsed);
  if (state.isClosed) {
    return;
  }
  if (revived === undefined) {
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? "agy is unavailable"));
    return;
  }
  state.deps.writeLine(controlOk(requestId, { added: revival.added, removed: revival.removed, errors: {} }));
}

async function handleSetMcpServersControl(
  state: AcpSessionState,
  requestId: string,
  request: JsonRecord,
): Promise<void> {
  let revival: PendingMcpRevival | undefined;
  await enqueueMcpMutation(state, async (): Promise<void> => {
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
      persistUpdatedMcpState(state, parsed);
      if (!state.hasEmittedSystemInit) {
        state.deps.writeLine(controlOk(requestId, { added, removed, errors: {} }));
        return;
      }
      revival = { parsed, added, removed };
      return;
    }
    const outcome = await refreshMcpOnResume(state, live, parsed);
    if (state.isClosed) {
      return;
    }
    if (outcome === "result") {
      pruneRemovedManifests(state, parsed.sdkNames);
      state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
      state.lastParsedMcp = parsed;
      live.drawer.setMcpServerNames(sessionCardServerNamesOf(parsed, state.ownMcpServers));
      state.deps.writeLine(controlOk(requestId, { added, removed, errors: {} }));
      return;
    }
    if (outcome === "ended") {
      detachDeadAcpSession(state, live.connection);
      persistUpdatedMcpState(state, parsed);
      revival = { parsed, added, removed };
      return;
    }
    state.deps.writeLine(controlError(requestId, "agy refused updated MCP servers"));
  });
  if (revival === undefined || state.isClosed) {
    return;
  }
  await finishSetMcpRevival(state, requestId, revival);
}

async function handleMcpReconnectControl(
  state: AcpSessionState,
  requestId: string,
  request?: JsonRecord,
): Promise<void> {
  let shouldRevive = false;
  await enqueueMcpMutation(state, async (): Promise<void> => {
    await refreshOwnMcpServers(state);
    if (state.isClosed) {
      return;
    }
    const { live } = state;
    if (live === undefined) {
      shouldRevive = true;
      return;
    }
    // The server's manifest stays until Desktop gives a new one: a running agy answers the resume at once and never
    // lists the server again, so its tools and serverInfo are still what it holds.
    const outcome = await refreshMcpOnResume(state, live, state.lastParsedMcp);
    if (state.isClosed) {
      return;
    }
    if (outcome === "result") {
      live.drawer.setMcpServerNames(sessionCardServerNamesOf(state.lastParsedMcp, state.ownMcpServers));
      const serverName = stringField(request, "serverName");
      if (serverName !== undefined && live.mcpWatches.has(serverName)) {
        rearmServerWatch(live.mcpWatches, serverName, state.deps.now());
      }
      state.deps.writeLine(controlOk(requestId));
      return;
    }
    if (outcome === "ended") {
      detachDeadAcpSession(state, live.connection);
      shouldRevive = true;
      return;
    }
    state.deps.writeLine(controlError(requestId, "agy refused MCP reconnect"));
  });
  if (!shouldRevive || state.isClosed) {
    return;
  }
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed) {
    return;
  }
  if (revived === undefined) {
    state.deps.writeLine(controlError(requestId, state.unusableReason ?? "agy is unavailable"));
    return;
  }
  state.deps.writeLine(controlOk(requestId));
}

export { enqueueMcpMutation, handleMcpReconnectControl, handleSetMcpServersControl, pruneRemovedManifests };
