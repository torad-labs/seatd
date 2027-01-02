import type { ParsedMcpServers, RequestedMcpServers } from "../../acp/acp.types.ts";
import { parseJsonRecordLine, recordField } from "../../acp/acp-json.policy.ts";
import {
  leftOutLaunchServerLines,
  leftOutServerLines,
  withLaunchMcpConfigs,
} from "../../acp/acp-mcp.policy.ts";

/**
 * Each server this session goes without, as a line for the log: one of Desktop's or of the launch's that cannot be
 * read, and one the launch names that only Desktop can serve when Desktop's opening did not offer it. A server named
 * twice is registered once.
 */
function leftOutServers(asked: RequestedMcpServers | undefined, launch: readonly string[]): string[] {
  const unserved = launch.flatMap((raw) => {
    const config = parseJsonRecordLine(raw);
    const specs = recordField(config, "mcpServers") ?? recordField(config, "servers");
    return Object.keys(specs ?? {}).filter(
      (name) => recordField(specs, name)?.type === "sdk" && asked?.sdkNames.includes(name) !== true,
    );
  });
  return [
    ...((asked && leftOutServerLines("Claude Desktop", asked)) ?? []),
    ...leftOutLaunchServerLines(launch),
    ...unserved.map(
      (name) => `seatd-pipe: left out --mcp-config's MCP server "${name}": Desktop did not offer to serve it`,
    ),
  ];
}

/** Whether the server `name` is another one than it was: at another address, or no longer served by Desktop itself. */
function isMoved(before: ParsedMcpServers, now: ParsedMcpServers, name: string): boolean {
  const address = ({ external }: ParsedMcpServers): string =>
    JSON.stringify(external.filter((server) => server.name === name));
  return address(before) !== address(now);
}

/** Desktop's servers, and those of the launch that Desktop does not name. */
function registration(asked: ParsedMcpServers, launch: readonly string[]): ParsedMcpServers {
  return withLaunchMcpConfigs(asked, launch);
}

export { isMoved, leftOutServers, registration };
