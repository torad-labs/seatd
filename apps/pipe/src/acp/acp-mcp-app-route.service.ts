import type { JsonRecord, RemoteMcpServer } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { sdkListingOf } from "./acp-mcp-listing.service.ts";
import { appUriOf } from "./acp-mcp-status.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isShownRunning } from "./acp-turn-progress.service.ts";

interface AppRoute {
  /** Every page `agy` was served of the server's tools. */
  readonly listing: JsonRecord;
  /** The page the listing began with: the route is the same one only while this is. */
  readonly firstPage: JsonRecord;
  readonly target?: RemoteMcpServer;
}

/** Only a listing served on this session's accepted route can authorize a page, never the shared agy catalog. */
function appRouteOf(state: AcpSessionState, name: string): AppRoute | undefined {
  const row = state.appliedMcp.find((server) => server.name === name);
  if (state.live === undefined || row?.status !== "connected" || state.isClosed) {
    return undefined;
  }
  if (row.transport === "sdk") {
    const listed = state.relayedListings.get(name);
    const since = state.live.mcpWatches.get(name)?.since;
    const listing = sdkListingOf(state, name);
    if (listed !== undefined && (since === undefined || listed.at >= since) && listing !== undefined) {
      return { listing: listing.toolsListResult, firstPage: listing.firstPage };
    }
  }
  const target = (state.previousExternalHttpTargets ?? state.externalHttpTargets)?.get(name)?.target;
  if (row.transport === "http" && target !== undefined) {
    const listing = state.bridge?.listedExternalToolsOf?.(target);
    if (listing !== undefined) {
      return { listing, firstPage: listing, target };
    }
  }
  return undefined;
}

/** Capture the route and the turn before forwarding; never re-run a tool to recover display data. */
function observeAppCall(
  state: AcpSessionState,
  { name, rpc, target }: { name: string; rpc: JsonRecord; target: RemoteMcpServer | undefined },
): ((reply: JsonRecord) => void) | undefined {
  if (!isShownRunning(state) || rpc.id === undefined || rpc.id === null || rpc.method !== "tools/call") {
    return undefined;
  }
  const route = appRouteOf(state, name);
  const params = recordField(rpc, "params");
  const toolName = stringField(params, "name");
  if (route === undefined || route.target !== target || toolName === undefined) {
    return undefined;
  }
  const tool = arrayField(route.listing, "tools")
    .filter(isJsonRecord)
    .find((entry) => entry.name === toolName);
  const uri = tool && appUriOf(tool);
  if (uri === undefined) {
    return undefined;
  }
  return state.live?.drawer.apps.begin({
    server: name,
    tool: toolName,
    input: recordField(params, "arguments") ?? {},
    uri,
    id: rpc.id,
    isCurrent: () => appRouteOf(state, name)?.firstPage === route.firstPage,
  });
}

export { appRouteOf, observeAppCall };
