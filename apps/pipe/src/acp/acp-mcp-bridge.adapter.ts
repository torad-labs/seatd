import type { JsonRecord, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import {
  prepareDesktopToolCall,
  withDesktopToolReply,
  withDesktopToolSchemas,
} from "./acp-desktop-tools.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { withMcpServerInstructions } from "./acp-guidance.policy.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import {
  isAuthorized,
  isLoopbackHostHeader,
  isWellKnownPath,
  randomBearerToken,
  serverNameFromPath,
} from "./acp-mcp-bridge-http.policy.ts";
import type { Undispatched } from "./acp-mcp-dispatch.policy.ts";
import { dispatcherToolOf, undispatchedCallOf } from "./acp-mcp-dispatch.policy.ts";
import { compactMcpToolsListResult } from "./acp-mcp-schema.policy.ts";
import { shareOfServer, toolNamesOf } from "./acp-mcp-share.policy.ts";
import {
  createStartSessionEnforcer,
  type StartSessionEnforcer,
} from "./acp-start-session-proposals.service.ts";

/*
 * Loopback Streamable HTTP bridge for Claude Desktop's in-app SDK MCP servers (`sdkMcpServers` / `{ type: "sdk" }`).
 * `agy` talks standard Streamable HTTP to `http://127.0.0.1:<port>/mcp/<serverName>` authenticated by a random
 * per-process Bearer token; this bridge answers `server/discover` locally, serves pre-captured Desktop
 * `sdkMcpServerManifests` for fast `initialize`/`tools/list` when available, returns 404 for OAuth `.well-known`
 * probes, and forwards all live calls (`tools/call`, uncached handshakes, etc.) to Desktop via `mcp_message`. With a
 * share (`acp-mcp-share.policy.ts`), `tools/list` declares only each server's eager tools and its dispatcher, and a
 * dispatcher call is forwarded as the call of the tool it names.
 */

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const MAX_BRIDGE_BODY_BYTES = 4_194_304;
const encoder = new TextEncoder();
const JSON_HEADERS = { "content-type": "application/json" } as const;

function sessionHeadersOf(
  sessions: Map<string, string>,
  serverName: string,
  method: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { ...JSON_HEADERS };
  if (method === "initialize") {
    let sessionId = sessions.get(serverName);
    if (sessionId === undefined) {
      sessionId = crypto.randomUUID();
      sessions.set(serverName, sessionId);
    }
    headers["mcp-session-id"] = sessionId;
  }
  return headers;
}

/**
 * `toolsListResult` as `agy` is given it: compacted, and held to the server's share when there is one. `dispatching`
 * keeps the servers given a dispatcher, the only ones whose `call_tool` the bridge takes as one.
 */
function toolsListFor(
  options: SdkBridgeOptions,
  serverName: string,
  toolsListResult: JsonRecord,
  dispatching: Set<string>,
): JsonRecord {
  const normalized = withDesktopToolSchemas(serverName, toolsListResult) ?? toolsListResult;
  if (options.share === undefined) {
    return compactMcpToolsListResult(normalized);
  }
  const server = shareOfServer(options.share, serverName, toolNamesOf(normalized).length);
  const dispatcher = dispatcherToolOf({
    serverName,
    server,
    dispatcher: options.share.dispatcher,
    toolsListResult: normalized,
  });
  if (dispatcher === undefined) {
    dispatching.delete(serverName);
  } else {
    dispatching.add(serverName);
  }
  return compactMcpToolsListResult(normalized, { server, dispatcher });
}

function cachedManifestReply(
  options: SdkBridgeOptions,
  serverName: string,
  parsed: JsonRecord,
  dispatching: Set<string>,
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
  if (method === "resources/list") {
    return { jsonrpc: "2.0", id: parsed.id, result: { resources: [] } };
  }
  if (method === "resources/templates/list") {
    return { jsonrpc: "2.0", id: parsed.id, result: { resourceTemplates: [] } };
  }
  return undefined;
}

/**
 * `parsed` as Desktop should see it: on a server the bridge gave a dispatcher, a dispatcher call becomes the call of
 * the tool it names. Anywhere else a tool of that name is the server's own and goes as it is.
 */
function undispatchedOf(
  options: SdkBridgeOptions,
  serverName: string,
  parsed: JsonRecord,
  dispatching: ReadonlySet<string>,
): Undispatched {
  const { share } = options;
  if (share === undefined || !dispatching.has(serverName)) {
    return { kind: "call", message: parsed };
  }
  return undispatchedCallOf(parsed, share.dispatcher);
}

function logBridge(bridge: SdkBridgeOptions, line: string): void {
  if (bridge.log === undefined) {
    process.stderr.write(`${line}\n`);
  } else {
    bridge.log(line);
  }
}

async function readPostJson(
  request: Request,
  serverName: string,
  bridge: SdkBridgeOptions,
): Promise<JsonRecord | Response> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      logBridge(
        bridge,
        `seatd-pipe: MCP bridge could not read request body for ${serverName}: ${describeError(error)}`,
      );
    }
    return new Response("invalid json", { status: HTTP_BAD_REQUEST });
  }
  if (!isJsonRecord(parsed)) {
    return new Response("expected json object", { status: HTTP_BAD_REQUEST });
  }
  return parsed;
}

async function handlePost(
  request: Request,
  context: {
    readonly serverName: string;
    readonly sessions: Map<string, string>;
    readonly dispatching: Set<string>;
    readonly bridge: SdkBridgeOptions;
    readonly enforcer: StartSessionEnforcer;
  },
): Promise<Response> {
  const parsed = await readPostJson(request, context.serverName, context.bridge);
  if (parsed instanceof Response) {
    return parsed;
  }
  const method = stringField(parsed, "method");
  if (method === "server/discover") {
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? null, result: {} }), {
      status: HTTP_OK,
      headers: JSON_HEADERS,
    });
  }
  const cached = cachedManifestReply(context.bridge, context.serverName, parsed, context.dispatching);
  const cachedList = recordField(cached, "result");
  if (method === "tools/list" && cachedList !== undefined) {
    context.bridge.onToolsListed?.(context.serverName, cachedList);
  }
  if (cached !== undefined) {
    return new Response(JSON.stringify(cached), {
      status: HTTP_OK,
      headers: sessionHeadersOf(context.sessions, context.serverName, method),
    });
  }
  if (parsed.id === undefined) {
    void context.bridge.forward(context.serverName, parsed).catch((error: unknown) => {
      logBridge(
        context.bridge,
        `seatd-pipe: MCP notification forward to ${context.serverName} failed: ${describeError(error)}`,
      );
    });
    return new Response(null, { status: HTTP_ACCEPTED });
  }
  const undispatched = undispatchedOf(context.bridge, context.serverName, parsed, context.dispatching);
  if (undispatched.kind === "refused") {
    return new Response(JSON.stringify(undispatched.reply), { status: HTTP_OK, headers: JSON_HEADERS });
  }
  const prepared = prepareDesktopToolCall(context.serverName, undispatched.message);
  if (prepared.kind === "refused") {
    return new Response(JSON.stringify(prepared.reply), { status: HTTP_OK, headers: JSON_HEADERS });
  }
  const { message } = prepared;
  const reply = await context.bridge.forward(context.serverName, message);
  let body: JsonRecord = reply ?? { jsonrpc: "2.0", id: parsed.id, result: {} };
  body = await context.enforcer.afterCall({ serverName: context.serverName, message, reply: body });
  body = withDesktopToolReply(context.serverName, body);
  const result = recordField(body, "result");
  if (method === "initialize" && result !== undefined) {
    const manifest = context.bridge.manifestOf?.(context.serverName);
    const normalizedTools = withDesktopToolSchemas(context.serverName, manifest?.toolsListResult);
    body = {
      ...body,
      result: withMcpServerInstructions(context.serverName, result, normalizedTools, {
        extraNote: context.bridge.extraInstructionsOf?.(context.serverName),
        share: context.bridge.share,
      }),
    };
  } else if (method === "tools/list" && result !== undefined) {
    const served = toolsListFor(context.bridge, context.serverName, result, context.dispatching);
    body = { ...body, result: served };
    context.bridge.onToolsListed?.(context.serverName, served);
  }
  return new Response(JSON.stringify(body), {
    status: HTTP_OK,
    headers: sessionHeadersOf(context.sessions, context.serverName, method),
  });
}

function isTurnedOff(bridge: SdkBridgeOptions, serverName: string): boolean {
  return bridge.share !== undefined && shareOfServer(bridge.share, serverName).isOff;
}

/** Starts a loopback HTTP server on an ephemeral port bridging `agy`'s MCP calls to Desktop's `sdk` channel. */
function startSdkMcpBridge(bridge: SdkBridgeOptions): Promise<SdkBridgeHandle> {
  const token = randomBearerToken();
  const expectedAuthBytes = encoder.encode(`Bearer ${token}`);
  const sessions = new Map<string, string>();
  const dispatching = new Set<string>();
  const enforcer = createStartSessionEnforcer({
    forward: bridge.forward,
    log:
      bridge.log ??
      ((line: string): void => {
        process.stderr.write(`${line}\n`);
      }),
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: MAX_BRIDGE_BODY_BYTES,
    fetch: async (request: Request): Promise<Response> => {
      if (!isLoopbackHostHeader(request)) {
        return new Response("forbidden", { status: HTTP_FORBIDDEN });
      }
      const { pathname } = new URL(request.url);
      if (isWellKnownPath(pathname)) {
        return new Response("not found", { status: HTTP_NOT_FOUND });
      }
      if (!isAuthorized(request, expectedAuthBytes)) {
        return new Response("unauthorized", { status: HTTP_UNAUTHORIZED });
      }
      const serverName = serverNameFromPath(pathname);
      // A server the share turns off is not handed to `agy`, and its path answers as one that is not there.
      if (serverName === undefined || isTurnedOff(bridge, serverName)) {
        return new Response("not found", { status: HTTP_NOT_FOUND });
      }
      if (request.method === "DELETE") {
        sessions.delete(serverName);
        return new Response(null, { status: HTTP_OK });
      }
      if (request.method === "POST") {
        return await handlePost(request, { serverName, sessions, dispatching, bridge, enforcer });
      }
      return new Response("method not allowed", { status: HTTP_METHOD_NOT_ALLOWED });
    },
  });
  return Promise.resolve({
    urlPrefix: `http://127.0.0.1:${server.port}/mcp`,
    token,
    close: (): void => {
      enforcer.close();
      void server.stop(true);
    },
  });
}

export { startSdkMcpBridge };
