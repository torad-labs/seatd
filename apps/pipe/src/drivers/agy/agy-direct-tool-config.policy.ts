import type { ParsedMcpServers } from "../../acp/acp.types.ts";
import { parseJsonRecordLine, recordField } from "../../acp/acp-json.policy.ts";
import {
  leftOutLaunchServerLines,
  parseInitializeMcpRequest,
  withLaunchMcpConfigs,
} from "../../acp/acp-mcp.policy.ts";
import { agyCatalogNameOf } from "../../acp/acp-mcp-status.policy.ts";

import type { ToolScope } from "./agy-direct-relay.types.ts";

function validName(name: string): boolean {
  return name.trim().length > 0 && name !== "." && name !== "..";
}

function isValidLaunchEntry(raw: string, launchKeys: Set<string>): boolean {
  const config = parseJsonRecordLine(raw);
  const specs = recordField(config, "mcpServers") ?? recordField(config, "servers");
  if (!specs || (config?.mcpServers !== undefined && config.servers !== undefined)) {
    return false;
  }
  for (const name of Object.keys(specs)) {
    const key = agyCatalogNameOf(name);
    if (!validName(name) || launchKeys.has(key) || recordField(specs, name)?.type === "sdk") {
      return false;
    }
    launchKeys.add(key);
  }
  return true;
}

function validTools(tools: ToolScope, launch: readonly string[]): boolean {
  if (leftOutLaunchServerLines(launch).length > 0) {
    return false;
  }
  const external = tools.external ?? [];
  const requestedNames = [...tools.names, ...external.map((server) => server.name)];
  if (requestedNames.some((name) => !validName(name))) {
    return false;
  }
  const requestedCatalogKeys = requestedNames.map(agyCatalogNameOf);
  if (new Set(requestedCatalogKeys).size !== requestedCatalogKeys.length) {
    return false;
  }
  const launchKeys = new Set<string>();
  if (!launch.every((raw) => isValidLaunchEntry(raw, launchKeys))) {
    return false;
  }
  const parsed = registration(tools, launch);
  return parsed.allNames.length === new Set(parsed.allNames.map(agyCatalogNameOf)).size;
}

function registration(tools: ToolScope, launch: readonly string[]): ParsedMcpServers {
  const base = parseInitializeMcpRequest({
    sdkMcpServers: [...tools.names],
    sdkMcpServerManifests: tools.manifests,
  });
  const external = tools.external ?? [];
  const merged: ParsedMcpServers = {
    external,
    sdkNames: base.sdkNames,
    allNames: [...new Set([...external.map((server) => server.name), ...base.sdkNames])],
    manifests: base.manifests,
  };
  return withLaunchMcpConfigs(merged, launch);
}

export { registration, validTools };
