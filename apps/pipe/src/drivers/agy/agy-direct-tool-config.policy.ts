import type { ParsedMcpServers } from "../../acp/acp.types.ts";
import { parseJsonRecordLine, recordField } from "../../acp/acp-json.policy.ts";
import {
  leftOutLaunchServerLines,
  parseInitializeMcpRequest,
  withLaunchMcpConfigs,
} from "../../acp/acp-mcp.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";

import type { ToolScope } from "./agy-direct-relay.types.ts";

function validTools(tools: ToolScope, launch: readonly string[]): boolean {
  if (leftOutLaunchServerLines(launch).length > 0) {
    return false;
  }
  // The generic merge de-duplicates names and skips SDK-only launch declarations.
  // A direct launch must not silently drop either kind of input.
  const seen = new Set(tools.names.map(agyCatalogNameOf));
  for (const raw of launch) {
    const config = parseJsonRecordLine(raw);
    const specs = recordField(config, "mcpServers") ?? recordField(config, "servers");
    if (!specs || (config?.mcpServers !== undefined && config.servers !== undefined)) {
      return false;
    }
    for (const name of Object.keys(specs)) {
      const key = agyCatalogNameOf(name);
      if (
        !name.trim() ||
        name === "." ||
        name === ".." ||
        seen.has(key) ||
        recordField(specs, name)?.type === "sdk"
      ) {
        return false;
      }
      seen.add(key);
    }
  }
  const parsed = registration(tools, launch);
  const sources = registration({ names: [], manifests: {} }, launch);
  return (
    parsed.allNames.length === seen.size &&
    parsed.allNames.length === tools.names.length + sources.external.length &&
    parsed.allNames.length === new Set(parsed.allNames.map(agyCatalogNameOf)).size
  );
}

function registration(tools: ToolScope, launch: readonly string[]): ParsedMcpServers {
  return withLaunchMcpConfigs(
    parseInitializeMcpRequest({ sdkMcpServers: [...tools.names], sdkMcpServerManifests: tools.manifests }),
    launch,
  );
}

export { registration, validTools };
