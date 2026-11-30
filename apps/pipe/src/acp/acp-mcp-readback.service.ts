import type { AcpSessionDeps, SdkMcpManifest } from "./acp.types.ts";
import type { AgyCatalogServer } from "./acp-context.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { mcpStatusRowsOf, unwaitedWatchOf } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer, McpWatch, OwnMcpServer } from "./acp-mcp-status.types.ts";

/*
 * Reads `agy`'s catalog for every server a session and `agy`'s own config name, and makes Desktop's Connectors rows
 * of it (`acp-mcp-status.policy.ts`). It needs only the session's edges, so the open that emits `system init` and the
 * session that answers `mcp_status` (`acp-mcp-status.service.ts`) both read back through it.
 */

interface McpView {
  readonly applied: readonly AppliedMcpServer[];
  readonly own?: readonly OwnMcpServer[] | undefined;
  readonly watches: ReadonlyMap<string, McpWatch>;
  readonly ownWatch: McpWatch | undefined;
  readonly manifests: ReadonlyMap<string, SdkMcpManifest>;
  /** When this session's `agy` last listed a relayed server's tools on the loopback. */
  toolsListedAt(serverName: string): number | undefined;
  /** Whether the rows carry the catalog's tool descriptions; `system init` needs only each server's status. */
  readonly isDescribed: boolean;
}

interface McpStatusRead {
  readonly rows: readonly AppliedMcpServer[];
  readonly catalog: readonly AgyCatalogServer[];
}

async function readMcpStatus(deps: AcpSessionDeps, view: McpView): Promise<McpStatusRead> {
  const own = view.own ?? deps.ownMcpServers ?? [];
  const names = [...view.applied.map((server) => server.name), ...own.map((server) => server.name)];
  let catalog: readonly AgyCatalogServer[] | undefined;
  if (deps.readAgyCatalog !== undefined && names.length > 0) {
    const loaded: readonly AgyCatalogServer[] | undefined = await deps
      .readAgyCatalog(names, { isDescribed: view.isDescribed })
      .catch((error: unknown): readonly AgyCatalogServer[] => {
        deps.log(`seatd-pipe: could not read agy MCP catalog: ${describeError(error)}`);
        return [];
      });
    // When a catalog reader exists, a failed or empty read must never masquerade as "no reader" (all connected).
    catalog = loaded ?? [];
  }
  const rows = mcpStatusRowsOf({
    desktop: view.applied,
    own,
    catalog,
    watches: view.watches,
    ownWatch: view.ownWatch,
    manifests: view.manifests,
    toolsListedAt: (serverName: string) => view.toolsListedAt(serverName),
    now: deps.now(),
  });
  return { rows, catalog: catalog ?? [] };
}

/**
 * A `session/resume` in the same `agy` process answers at once: a server it adds for the first time is watched from
 * its start. One it removes keeps its watch, as `agy` 1.5.15 keeps that server connected, so when it is added again
 * `agy`, which neither initializes nor lists it again (probed November 24, 2026), still has it from its earlier
 * listing.
 */
function noteResumedServers(watches: Map<string, McpWatch>, names: readonly string[], at: number): void {
  for (const name of names) {
    if (!watches.has(name)) {
      watches.set(name, unwaitedWatchOf(at));
    }
  }
}

/** Extends `settledAt` for a server being reconnected while keeping `since` so an earlier listing still counts. */
function rearmServerWatch(watches: Map<string, McpWatch>, serverName: string, at: number): void {
  const fresh = unwaitedWatchOf(at);
  const existing = watches.get(serverName);
  if (existing === undefined) {
    watches.set(serverName, fresh);
    return;
  }
  watches.set(serverName, {
    since: existing.since,
    settledAt: Math.max(existing.settledAt, fresh.settledAt),
  });
}

export type { McpStatusRead, McpView };
export { noteResumedServers, readMcpStatus, rearmServerWatch };
