import { arrayField } from "./acp-json.policy.ts";
import type { ListedPage } from "./acp-sdk-bridge.types.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { ToolListing } from "./acp-session-state.types.ts";

/* The tools of a Desktop SDK server as this session's `agy` was listed them, page by page. */

/** The accepted SDK catalog: all `agy` was listed, or the page Desktop supplied while `agy` has not listed it yet. */
function sdkListingOf(state: AcpSessionState, name: string): ToolListing | undefined {
  const listed = state.relayedListings.get(name);
  const supplied = (state.previousSdkManifests ?? state.sdkManifests).get(name)?.toolsListResult;
  if (supplied === undefined || listed?.firstPage === supplied) {
    return listed;
  }
  return { firstPage: supplied, toolsListResult: supplied };
}

/** `agy` was listed a page of a relayed server's tools. A page asked for by its cursor adds to the listing. */
function noteToolsListed(state: AcpSessionState, serverName: string, { page, hasCursor }: ListedPage): void {
  const at = state.deps.now();
  const begun = state.relayedListings.get(serverName);
  if (!hasCursor || begun === undefined) {
    state.relayedListings.set(serverName, { at, firstPage: page, toolsListResult: page });
    return;
  }
  const tools = [...arrayField(begun.toolsListResult, "tools"), ...arrayField(page, "tools")];
  state.relayedListings.set(serverName, {
    at,
    firstPage: begun.firstPage,
    toolsListResult: { ...page, tools },
  });
}

export { noteToolsListed, sdkListingOf };
