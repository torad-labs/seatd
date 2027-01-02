import type { ParsedMcpServers, SdkMcpManifest } from "./acp.types.ts";
import { mcpFolderNamesOf, registerMcpServers } from "./acp-delivery.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { resolveAgyServers } from "./acp-session-bridge.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";

/*
 * Gives a live `agy` the session's MCP servers as they now are: registers them in the folder it reads them from. The
 * brief they make goes with the next message (`prepareTurnDelivery`). A change that cannot be registered is undone.
 */

function restoreManifests(
  target: Map<string, SdkMcpManifest>,
  snapshot: ReadonlyMap<string, SdkMcpManifest>,
): void {
  target.clear();
  for (const [name, manifest] of snapshot.entries()) {
    target.set(name, manifest);
  }
}

/**
 * How the servers added to a live session are watched. Registered in its MCP folder, `agy` connects one when its next
 * turn starts, so it is pending until then (`prepareTurnDelivery`). Left out of the folder because `agy`'s own config
 * names it, it is watched as `agy`'s own are, from the process's start. A server already watched keeps its connection,
 * unless it has a new HTTP route.
 */
function watchAdded(
  state: AcpSessionState,
  live: LiveSession,
  previousTargets: AcpSessionState["externalHttpTargets"],
): void {
  const pending = { since: state.deps.now(), settledAt: Number.POSITIVE_INFINITY };
  const inFolder = new Set(mcpFolderNamesOf(state, state.handedServers));
  for (const { name } of state.handedServers) {
    const hasMoved = previousTargets?.get(name) !== state.externalHttpTargets?.get(name);
    if (hasMoved || !live.mcpWatches.has(name)) {
      let watch = live.ownMcpWatch;
      if (inFolder.has(name)) {
        watch = pending;
      }
      live.mcpWatches.set(name, watch);
    }
  }
}

async function refreshMcpServers(
  state: AcpSessionState,
  live: LiveSession,
  parsed: ParsedMcpServers,
): Promise<void> {
  const previousManifests = new Map(state.sdkManifests);
  const previousTargets = state.externalHttpTargets;
  state.previousExternalHttpTargets = previousTargets;
  state.previousSdkManifests = previousManifests;
  try {
    const servers = await resolveAgyServers(state, parsed);
    registerMcpServers(state, servers);
    state.handedServers = servers;
    watchAdded(state, live, previousTargets);
  } catch (error: unknown) {
    restoreManifests(state.sdkManifests, previousManifests);
    state.externalHttpTargets = previousTargets;
    throw error;
  } finally {
    state.previousExternalHttpTargets = undefined;
    state.previousSdkManifests = undefined;
    state.bridge?.retainExternalHttp?.(
      new Set(Array.from(state.externalHttpTargets?.values() ?? [], ({ target }) => target)),
    );
  }
}

export { refreshMcpServers };
