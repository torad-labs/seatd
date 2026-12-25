import type { ParsedMcpServers, SdkMcpManifest } from "../acp/acp.types.ts";
import type { AppliedMcpServer } from "../acp/acp-mcp-status.types.ts";
import type { CodexState } from "./codex.types.ts";

/*
 * The MCP servers a Codex session should have, against those its Codex was opened with. Codex takes its servers as
 * launch flags, so any difference is a restart owed (`codex-restart.service.ts`): a server added, removed, changed, or
 * switched on or off, a Desktop server whose tools changed, and one the person asked to reconnect, which is forgotten
 * from what Codex was opened with. The difference is worked out from what is held now, never kept as a flag, so the
 * same list sent again owes nothing, and a change taken back before Codex restarted owes nothing either.
 */

type McpState = Pick<CodexState, "mcpServers" | "mcpOff" | "openedMcp" | "sdkManifests">;

/** The servers Codex is to be opened with: Desktop's, without those the person switched off. */
function wantedMcpOf({ mcpServers, mcpOff }: McpState): ParsedMcpServers {
  const isOn = (server: string): boolean => !mcpOff.has(server);
  return {
    ...mcpServers,
    external: mcpServers.external.filter((server) => isOn(server.name)),
    sdkNames: mcpServers.sdkNames.filter(isOn),
    allNames: mcpServers.allNames.filter(isOn),
  };
}

/** What a Codex opened now would be given of each server: an external one's launch, a Desktop one's tools. */
function mcpToOpenOf(state: McpState): Map<string, string> {
  const wanted = wantedMcpOf(state);
  const external = new Map(wanted.external.map((server) => [server.name, server]));
  const manifestOf = (server: string): SdkMcpManifest | undefined => state.sdkManifests.get(server);
  return new Map(
    wanted.allNames.map((server) => [
      server,
      JSON.stringify(external.get(server) ?? manifestOf(server)?.toolsListResult ?? {}),
    ]),
  );
}

function isMcpChangeOwed(state: McpState): boolean {
  const wanted = mcpToOpenOf(state);
  return (
    wanted.size !== state.openedMcp.size ||
    [...wanted].some(([server, given]) => state.openedMcp.get(server) !== given)
  );
}

/** What Codex would be restarted with, to tell one change from another. */
function mcpChangeOf(state: McpState): string {
  return JSON.stringify([...mcpToOpenOf(state)].toSorted(([one], [other]) => one.localeCompare(other)));
}

/** Desktop's Connectors rows: a server Codex has yet to be restarted with is pending. */
function codexMcpRowsOf(state: McpState): readonly AppliedMcpServer[] {
  const wanted = mcpToOpenOf(state);
  return state.mcpServers.allNames.map((server) => {
    const given = wanted.get(server);
    if (given === undefined) {
      return { name: server, status: "disabled" };
    }
    if (state.openedMcp.get(server) === given) {
      return { name: server, status: "connected" };
    }
    return { name: server, status: "pending" };
  });
}

export { codexMcpRowsOf, isMcpChangeOwed, mcpChangeOf, mcpToOpenOf, wantedMcpOf };
