import type { JsonRecord, ParsedMcpServers, SdkMcpManifest } from "../acp/acp.types.ts";
import { recordField, stringField } from "../acp/acp-json.policy.ts";
import { agyCatalogNameOf } from "../acp/acp-mcp-status.policy.ts";
import type { AppliedMcpServer } from "../acp/acp-mcp-status.types.ts";
import type { CodexState } from "./codex.types.ts";

/*
 * The MCP servers a Codex session should have, against those its Codex was opened with. Codex takes its servers as
 * launch flags, so any difference is a restart owed (`codex-restart.service.ts`): a server added, removed, changed, or
 * switched on or off, a Desktop server whose tools changed, and one the person asked to reconnect, which is forgotten
 * from what Codex was opened with. The difference is worked out from what is held now, never kept as a flag, so the
 * same list sent again owes nothing, and a change taken back before Codex restarted owes nothing either.
 *
 * Codex takes no server name with a space, and splits the flag that names one at each dot, quoted or not (codex-cli
 * 0.170.0). So a server is given to it under the name `agy` is given (`Claude Browser` is `Claude_Browser`), and what
 * Codex says of a server is read back under Desktop's name.
 */

type McpState = Pick<CodexState, "mcpServers" | "mcpOff" | "openedMcp" | "sdkManifests">;
type ServerNames = Pick<CodexState, "codexServerNames">;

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

/**
 * What Codex is to call each of `servers`, by Desktop's name. Of two written alike, one already named so keeps its
 * name, and any other is numbered.
 */
function codexServerNamesOf(servers: readonly string[]): ReadonlyMap<string, string> {
  const taken = new Set(servers.filter((server) => agyCatalogNameOf(server) === server));
  const names = new Map([...taken].map((server) => [server, server]));
  for (const server of servers.filter((one) => !taken.has(one))) {
    const plain = agyCatalogNameOf(server);
    let name = plain;
    for (let copy = 2; taken.has(name); copy += 1) {
      name = `${plain}_${copy}`;
    }
    taken.add(name);
    names.set(server, name);
  }
  return names;
}

/** What the session's Codex calls the server Desktop calls `server`. */
function codexServerNameOf({ codexServerNames }: ServerNames, server: string): string {
  return codexServerNames.get(server) ?? server;
}

/** What Desktop calls the server Codex calls `named`; one of the person's own Codex settings has no other name. */
function desktopServerNameOf({ codexServerNames }: ServerNames, named: string): string {
  return [...codexServerNames].find(([, name]) => name === named)?.[0] ?? named;
}

/** The `params` of a line of Codex's, with the server that asks, or that a step calls, under Desktop's name. */
function withDesktopServerNames(state: ServerNames, params: JsonRecord): JsonRecord {
  const asking = stringField(params, "serverName");
  const item = recordField(params, "item");
  const called = stringField(item, "server");
  return {
    ...params,
    ...(asking !== undefined && { serverName: desktopServerNameOf(state, asking) }),
    ...(called !== undefined && { item: { ...item, server: desktopServerNameOf(state, called) } }),
  };
}

export {
  codexMcpRowsOf,
  codexServerNameOf,
  codexServerNamesOf,
  isMcpChangeOwed,
  mcpChangeOf,
  mcpToOpenOf,
  wantedMcpOf,
  withDesktopServerNames,
};
