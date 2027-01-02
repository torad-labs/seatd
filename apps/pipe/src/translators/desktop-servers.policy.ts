import type { RequestedMcpServers } from "../acp/acp.types.ts";
import { arrayField, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { parseInitializeMcpRequest } from "../acp/acp-mcp.policy.ts";
import type { Command } from "../stream/operation.types.ts";

/*
 * The MCP servers Desktop gives a chat: those it serves itself, and those with an address or a command of their own. One
 * that cannot be taken is left out by its name, with why, and never keeps the others from the chat.
 */

/** A name that is no step of an address: nothing could be asked for under it. */
function isNameless(name: string): boolean {
  return ["", ".", ".."].includes(name.trim());
}

function askedServers(request: JsonRecord): RequestedMcpServers {
  const asked = parseInitializeMcpRequest(request);
  const nameless = asked.allNames.filter(isNameless);
  const isNamed = (name: string): boolean => !nameless.includes(name);
  return {
    external: asked.external.filter(({ name }) => isNamed(name)),
    sdkNames: asked.sdkNames.filter(isNamed),
    allNames: asked.allNames.filter(isNamed),
    manifests: asked.manifests,
    errors: {
      ...asked.errors,
      ...Object.fromEntries(
        nameless.map((name) => [name, "Invalid MCP server config: no server can be asked for by this name"]),
      ),
    },
  };
}

/** The servers of an opening. What of them is not taken is named in `omitted`. */
function openedServers(request: JsonRecord, omitted: string[]): RequestedMcpServers | undefined {
  const servers = askedServers(request);
  const relayed = arrayField(request, "sdkMcpServers");
  if (relayed.some((name) => typeof name !== "string" || isNameless(name))) {
    omitted.push("sdkMcpServers");
  }
  const described = Object.keys(recordField(request, "sdkMcpServerManifests") ?? {});
  if (described.some((name) => !(servers.sdkNames.includes(name) && servers.manifests.has(name)))) {
    omitted.push("sdkMcpServerManifests");
  }
  const configured = recordField(request, "mcpServers") ?? recordField(request, "servers") ?? {};
  omitted.push(
    ...Object.keys(servers.errors)
      .filter((name) => name in configured)
      .map((name) => `mcpServers.${name}`),
  );
  if (servers.allNames.length > 0) {
    return servers;
  }
}

function replaceTools(id: string, request: JsonRecord): Command {
  if (!recordField(request, "servers")) {
    return { kind: "invalid", id };
  }
  return { kind: "replaceTools", id, servers: askedServers(request) };
}

function reconnectTools(id: string, request: JsonRecord): Command {
  const server = stringField(request, "serverName");
  if (server === undefined) {
    return { kind: "invalid", id };
  }
  return { kind: "reconnectTools", id, server };
}

function switchTools(id: string, request: JsonRecord): Command {
  const server = stringField(request, "serverName");
  if (server === undefined || typeof request.enabled !== "boolean") {
    return { kind: "invalid", id };
  }
  return { kind: "switchTools", id, server, isOn: request.enabled };
}

export { openedServers, reconnectTools, replaceTools, switchTools };
