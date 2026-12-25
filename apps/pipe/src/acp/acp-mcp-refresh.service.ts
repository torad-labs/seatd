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
import { refreshMcpServers } from "./acp-mcp-register.service.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";
import { type AcpSessionState, storeManifests } from "./acp-session-mcp.service.ts";

/*
 * Serialized live MCP server updates (`mcp_set_servers` and `mcp_reconnect`) for
 * a Desktop `agy` session, including re-reading `agy`'s own MCP config and extending reconnect watches.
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
  // `agy` keeps its connection to a removed server and does not list its tools again when the server comes back, so
  // the listing is kept. It begins anew: a call from before the removal is not one of the server that came back.
  for (const [name, listing] of state.relayedListings) {
    if (!retained.has(name)) {
      state.relayedListings.set(name, { ...listing, firstPage: { ...listing.firstPage } });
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
  readonly errors: Readonly<Record<string, string>>;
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
  const { added, removed, errors } = revival;
  state.deps.writeLine(controlOk(requestId, { added, removed, errors }));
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
    const requested = parseInitializeMcpRequest(request);
    const { errors } = requested;
    const parsed = withLaunchMcpConfigs(requested, state.deps.launch.mcpConfigs, state.ownMcpServers);
    const previous = new Set(state.appliedMcp.map((entry) => entry.name));
    const nextNames = new Set(parsed.allNames);
    const added = parsed.allNames.filter((name) => !previous.has(name));
    const removed = [...previous].filter((name) => !nextNames.has(name));
    const { live } = state;
    if (live === undefined) {
      persistUpdatedMcpState(state, parsed);
      if (!state.hasEmittedSystemInit) {
        state.deps.writeLine(controlOk(requestId, { added, removed, errors }));
        return;
      }
      revival = { parsed, added, removed, errors };
      return;
    }
    await refreshMcpServers(state, live, parsed);
    if (state.isClosed) {
      return;
    }
    pruneRemovedManifests(state, parsed.sdkNames);
    state.appliedMcp = appliedListOf(parsed, state.deps.mcpShare);
    state.lastParsedMcp = parsed;
    live.drawer.setMcpServerNames(sessionCardServerNamesOf(parsed, state.ownMcpServers));
    state.deps.writeLine(controlOk(requestId, { added, removed, errors }));
  });
  if (revival === undefined || state.isClosed) {
    return;
  }
  await finishSetMcpRevival(state, requestId, revival);
}

/** Whether Connectors lists `serverName` for this session: one Desktop handed over, or one of `agy`'s own. */
function isSessionServer(state: AcpSessionState, serverName: string): boolean {
  return [...state.appliedMcp, ...state.ownMcpServers].some(({ name }) => name === serverName);
}

/** Desktop asked for a server again. None named, or one the session does not have, is refused as Claude Code does. */
async function handleMcpReconnectControl(
  state: AcpSessionState,
  requestId: string,
  request?: JsonRecord,
): Promise<void> {
  const serverName = stringField(request, "serverName");
  if (serverName === undefined) {
    state.deps.writeLine(controlError(requestId, "mcp_reconnect: serverName must be a string"));
    return;
  }
  let shouldRevive = false;
  await enqueueMcpMutation(state, async (): Promise<void> => {
    await refreshOwnMcpServers(state);
    if (state.isClosed) {
      return;
    }
    if (!isSessionServer(state, serverName)) {
      state.deps.writeLine(controlError(requestId, `Server not found: ${serverName}`));
      return;
    }
    const { live } = state;
    if (live === undefined) {
      shouldRevive = true;
      return;
    }
    // The server's manifest stays until Desktop gives a new one: its tools and serverInfo are still what it holds.
    await refreshMcpServers(state, live, state.lastParsedMcp);
    if (state.isClosed) {
      return;
    }
    live.drawer.setMcpServerNames(sessionCardServerNamesOf(state.lastParsedMcp, state.ownMcpServers));
    if (live.mcpWatches.has(serverName)) {
      rearmServerWatch(live.mcpWatches, serverName, state.deps.now());
    }
    state.deps.writeLine(controlOk(requestId));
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
