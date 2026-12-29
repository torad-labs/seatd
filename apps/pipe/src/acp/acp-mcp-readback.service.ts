import { messageOf } from "@seatd/protocol/thrown-error";
import type { AcpSessionDeps, SdkMcpManifest } from "./acp.types.ts";
import type { AgyCatalogServer } from "./acp-context.types.ts";
import { type McpStatusInput, mcpStatusRowsOf, unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer, McpWatch, OwnMcpServer } from "./acp-mcp-status.types.ts";

/*
 * Reads `agy`'s catalog for every server a session and `agy`'s own config name, and makes Desktop's Connectors rows
 * of it (`acp-mcp-status.policy.ts`). It needs only the session's edges, so the open that emits `system init` and the
 * session that answers `mcp_status` (`acp-mcp-status.service.ts`) both read back through it.
 */

interface McpEvidence extends Pick<McpStatusInput, "toolsListedAt" | "externalHttpReadbackOf"> {
  readonly applied: readonly AppliedMcpServer[];
  readonly own?: readonly OwnMcpServer[] | undefined;
}

interface McpView extends McpEvidence {
  readonly watches: ReadonlyMap<string, McpWatch>;
  readonly ownWatch: McpWatch | undefined;
  readonly manifests: ReadonlyMap<string, SdkMcpManifest>;
  /** Whether the rows carry the catalog's tool descriptions; `system init` needs only each server's status. */
  readonly isDescribed: boolean;
}

async function readMcpStatus(deps: AcpSessionDeps, view: McpView): Promise<readonly AppliedMcpServer[]> {
  const own = view.own ?? deps.ownMcpServers ?? [];
  const names = [...view.applied.map((server) => server.name), ...own.map((server) => server.name)];
  let catalog: readonly AgyCatalogServer[] | undefined;
  if (deps.readAgyCatalog !== undefined && names.length > 0) {
    // When a catalog reader exists, a failed or empty read must never masquerade as "no reader" (all connected).
    catalog = await deps
      .readAgyCatalog(names, { isDescribed: view.isDescribed })
      .catch((error: unknown): readonly AgyCatalogServer[] => {
        deps.log(`seatd-pipe: could not read agy MCP catalog: ${messageOf(error)}`);
        return [];
      });
  }
  return mcpStatusRowsOf({
    desktop: view.applied,
    own,
    catalog,
    watches: view.watches,
    ownWatch: view.ownWatch,
    manifests: view.manifests,
    toolsListedAt: (serverName: string) => view.toolsListedAt(serverName),
    externalHttpReadbackOf: view.externalHttpReadbackOf,
    now: deps.now(),
  });
}

/**
 * Extends `settledAt` for a server being reconnected while keeping `since` so an earlier listing still counts. A watch
 * that waits for a native restart is left to it: the restart settles that very watch (`reconnectNative`). A server with
 * no watch gets none.
 */
function rearmServerWatch(watches: Map<string, McpWatch>, serverName: string, at: number): void {
  const existing = watches.get(serverName);
  if (
    existing === undefined ||
    (existing.isNativeReconnect === true && existing.settledAt === Number.POSITIVE_INFINITY)
  ) {
    return;
  }
  watches.set(serverName, {
    since: existing.since,
    settledAt: Math.max(existing.settledAt, unwaitedWatchOf(at).settledAt),
  });
}

export type { McpEvidence, McpView };
export { readMcpStatus, rearmServerWatch };
