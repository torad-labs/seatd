import type { JsonRecord, SdkBridgeOptions, SdkMcpManifest } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";

/*
 * What the loopback SDK MCP bridge (`acp-mcp-bridge.adapter.ts`) answers of a server itself: the `initialize` and
 * `tools/list` results Desktop captured for it, as Desktop gave them, and an empty resource list for a server that
 * has no resources. Nothing of a server's instructions, tool descriptions or input schemas is rewritten on the way
 * unless the translator asks for it (`reshape`, the Codex translator's alone).
 */

function shouldShortCircuitResources(manifest: SdkMcpManifest): boolean {
  if (manifest.initializeResult === undefined) {
    return false;
  }
  const resources = recordField(manifest.initializeResult, "capabilities")?.resources;
  return resources === undefined || resources === null || resources === false;
}

function hasCursor(rpc: JsonRecord): boolean {
  return recordField(rpc, "params")?.cursor !== undefined;
}

/**
 * Serves pre-captured Desktop manifest replies locally when available. Only short-circuits `resources/list` and
 * `resources/templates/list` when `initializeResult.capabilities.resources` is absent, forwarding capable servers.
 */
function cachedManifestReply(
  options: SdkBridgeOptions,
  serverName: string,
  parsed: JsonRecord,
): JsonRecord | undefined {
  const method = stringField(parsed, "method");
  const manifest = options.manifestOf?.(serverName);
  if (manifest === undefined || parsed.id === undefined) {
    return undefined;
  }
  if (method === "initialize" && manifest.initializeResult !== undefined) {
    return { jsonrpc: "2.0", id: parsed.id, result: manifest.initializeResult };
  }
  // A Desktop manifest is the first page. A cursor belongs to the live server, not that cached page.
  if (method === "tools/list" && manifest.toolsListResult !== undefined && !hasCursor(parsed)) {
    return { jsonrpc: "2.0", id: parsed.id, result: manifest.toolsListResult };
  }
  if (method === "resources/list" && shouldShortCircuitResources(manifest)) {
    return { jsonrpc: "2.0", id: parsed.id, result: { resources: [] } };
  }
  if (method === "resources/templates/list" && shouldShortCircuitResources(manifest)) {
    return { jsonrpc: "2.0", id: parsed.id, result: { resourceTemplates: [] } };
  }
  return undefined;
}

/**
 * The reply the agent is given to `initialize` or `tools/list`: Desktop's own, whole, unless the translator asked
 * for a reshaping. The session is told what was served.
 */
function servedReplyOf(
  bridge: SdkBridgeOptions,
  served: { readonly serverName: string; readonly rpc: JsonRecord; readonly reply: JsonRecord },
): JsonRecord {
  const { serverName, rpc, reply } = served;
  const method = stringField(rpc, "method");
  const result = recordField(reply, "result");
  if (result === undefined) {
    return reply;
  }
  if (method === "initialize") {
    const answered = bridge.reshape?.initialize(serverName, result) ?? result;
    bridge.onInitialized?.(serverName, answered);
    return { ...reply, result: answered };
  }
  if (method === "tools/list") {
    const answered = bridge.reshape?.toolsList(serverName, result) ?? result;
    bridge.onToolsListed?.(serverName, { page: answered, hasCursor: hasCursor(rpc) });
    return { ...reply, result: answered };
  }
  return reply;
}

export { cachedManifestReply, servedReplyOf };
