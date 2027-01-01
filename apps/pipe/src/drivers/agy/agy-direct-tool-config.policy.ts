import type { ParsedMcpServers } from "../../acp/acp.types.ts";
import { parseJsonRecordLine, recordField } from "../../acp/acp-json.policy.ts";
import {
  leftOutLaunchServerLines,
  parseInitializeMcpRequest,
  withLaunchMcpConfigs,
} from "../../acp/acp-mcp.policy.ts";

import type { ToolScope } from "./agy-direct-relay.types.ts";

/**
 * Each server a launch names that this session goes without, as a line for the log: one that cannot be read, and one
 * that only Desktop can serve when Desktop's opening did not offer it. A server named twice is registered once.
 */
function leftOutServers(tools: ToolScope, launch: readonly string[]): string[] {
  const unserved = launch.flatMap((raw) => {
    const config = parseJsonRecordLine(raw);
    const specs = recordField(config, "mcpServers") ?? recordField(config, "servers");
    return Object.keys(specs ?? {}).filter(
      (name) => recordField(specs, name)?.type === "sdk" && !tools.names.includes(name),
    );
  });
  return [
    ...leftOutLaunchServerLines(launch),
    ...unserved.map(
      (name) => `seatd-pipe: left out --mcp-config's MCP server "${name}": Desktop did not offer to serve it`,
    ),
  ];
}

function registration(tools: ToolScope, launch: readonly string[]): ParsedMcpServers {
  return withLaunchMcpConfigs(
    parseInitializeMcpRequest({ sdkMcpServers: [...tools.names], sdkMcpServerManifests: tools.manifests }),
    launch,
  );
}

export { leftOutServers, registration };
