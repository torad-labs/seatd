import type { JsonRecord, SdkBridgeOptions, SdkMcpManifest } from "./acp.types.ts";
import { withDesktopToolSchemas } from "./acp-desktop-tools.policy.ts";
import { withMcpServerInstructions } from "./acp-guidance.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { Undispatched } from "./acp-mcp-dispatch.policy.ts";
import { dispatcherToolOf, undispatchedCallOf } from "./acp-mcp-dispatch.policy.ts";
import { compactMcpToolsListResult } from "./acp-mcp-schema.policy.ts";
import { shareOfServer, toolNamesOf } from "./acp-mcp-share.policy.ts";

/*
 * Pure manifest caching, schema compaction, resource capability gating, and dispatcher eligibility derivation
 * for the loopback SDK MCP bridge (`acp-mcp-bridge.adapter.ts`).
 */

function shareEntryOf(
  options: SdkBridgeOptions,
  serverName: string,
  toolsListResult: JsonRecord,
):
  | {
      readonly normalized: JsonRecord;
      readonly server: ReturnType<typeof shareOfServer>;
      readonly dispatcher: JsonRecord | undefined;
    }
  | undefined {
  const normalized = withDesktopToolSchemas(serverName, toolsListResult) ?? toolsListResult;
  if (options.share === undefined) {
    return undefined;
  }
  const server = shareOfServer(options.share, serverName, toolNamesOf(normalized).length);
  const dispatcher = dispatcherToolOf({
    serverName,
    server,
    dispatcher: options.share.dispatcher,
    toolsListResult: normalized,
  });
  return { normalized, server, dispatcher };
}

function toolsListFor(
  options: SdkBridgeOptions,
  serverName: string,
  toolsListResult: JsonRecord,
  dispatching: Map<string, boolean>,
): JsonRecord {
  const shared = shareEntryOf(options, serverName, toolsListResult);
  if (shared === undefined) {
    return compactMcpToolsListResult(withDesktopToolSchemas(serverName, toolsListResult) ?? toolsListResult);
  }
  dispatching.set(serverName, shared.dispatcher !== undefined);
  return compactMcpToolsListResult(shared.normalized, {
    server: shared.server,
    dispatcher: shared.dispatcher,
  });
}

function shouldShortCircuitResources(manifest: SdkMcpManifest): boolean {
  if (manifest.initializeResult === undefined) {
    return false;
  }
  const resources = recordField(manifest.initializeResult, "capabilities")?.resources;
  return resources === undefined || resources === null || resources === false;
}

/**
 * Serves pre-captured Desktop manifest replies locally when available. Only short-circuits `resources/list` and
 * `resources/templates/list` when `initializeResult.capabilities.resources` is absent, forwarding capable servers.
 */
function cachedManifestReply(
  options: SdkBridgeOptions,
  serverName: string,
  parsed: JsonRecord,
  dispatching: Map<string, boolean>,
): JsonRecord | undefined {
  const method = stringField(parsed, "method");
  const manifest = options.manifestOf?.(serverName);
  if (manifest === undefined || parsed.id === undefined) {
    return undefined;
  }
  if (method === "initialize" && manifest.initializeResult !== undefined) {
    const normalizedTools = withDesktopToolSchemas(serverName, manifest.toolsListResult);
    return {
      jsonrpc: "2.0",
      id: parsed.id,
      result: withMcpServerInstructions(serverName, manifest.initializeResult, normalizedTools, {
        extraNote: options.extraInstructionsOf?.(serverName),
        share: options.share,
      }),
    };
  }
  if (method === "tools/list" && manifest.toolsListResult !== undefined) {
    return {
      jsonrpc: "2.0",
      id: parsed.id,
      result: toolsListFor(options, serverName, manifest.toolsListResult, dispatching),
    };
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
 * Rewrites a dispatcher `call_tool` into the target tool call when the server was given a dispatcher, lazily
 * deriving eligibility from the pre-captured manifest if `tools/list` has not been called on this bridge yet.
 */
function undispatchedOf(
  options: SdkBridgeOptions,
  serverName: string,
  parsed: JsonRecord,
  dispatching: Map<string, boolean>,
): Undispatched {
  const { share } = options;
  if (share === undefined) {
    return { kind: "call", message: parsed };
  }
  let isDispatching = dispatching.get(serverName);
  if (isDispatching === undefined) {
    const manifestTools = options.manifestOf?.(serverName)?.toolsListResult;
    if (manifestTools === undefined) {
      return { kind: "call", message: parsed };
    }
    isDispatching = shareEntryOf(options, serverName, manifestTools)?.dispatcher !== undefined;
    dispatching.set(serverName, isDispatching);
  }
  if (isDispatching !== true) {
    return { kind: "call", message: parsed };
  }
  return undispatchedCallOf(parsed, share.dispatcher);
}

/** Enriches a forwarded `initialize` or `tools/list` response with instructions and share-compacted schemas. */
function enrichForwardedReply(
  bridge: SdkBridgeOptions,
  dispatching: Map<string, boolean>,
  options: { readonly serverName: string; readonly method: string | undefined; readonly body: JsonRecord },
): JsonRecord {
  const { serverName, method, body } = options;
  const result = recordField(body, "result");
  if (method === "initialize" && result !== undefined) {
    const normalizedTools = withDesktopToolSchemas(
      serverName,
      bridge.manifestOf?.(serverName)?.toolsListResult,
    );
    return {
      ...body,
      result: withMcpServerInstructions(serverName, result, normalizedTools, {
        extraNote: bridge.extraInstructionsOf?.(serverName),
        share: bridge.share,
      }),
    };
  }
  if (method === "tools/list" && result !== undefined) {
    const served = toolsListFor(bridge, serverName, result, dispatching);
    bridge.onToolsListed?.(serverName, served);
    return { ...body, result: served };
  }
  return body;
}

export { cachedManifestReply, enrichForwardedReply, undispatchedOf };
