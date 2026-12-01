import type { JsonRecord, JsonValue, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import { prepareDesktopToolCall, withDesktopToolReply } from "./acp-desktop-tools.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { createExternalMcpProxy } from "./acp-external-mcp.adapter.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import {
  isAuthorized,
  isLoopbackHostHeader,
  isWellKnownPath,
  randomBearerToken,
  serverNameFromPath,
} from "./acp-mcp-bridge-http.policy.ts";
import {
  cachedManifestReply,
  enrichForwardedReply,
  undispatchedOf,
} from "./acp-mcp-bridge-manifest.policy.ts";
import { EXTERNAL_ROUTE_PARAM } from "./acp-mcp-external.policy.ts";
import { shareOfServer } from "./acp-mcp-share.policy.ts";
import {
  createStartSessionEnforcer,
  type StartSessionEnforcer,
} from "./acp-start-session-proposals.service.ts";

/*
 * Loopback Streamable HTTP bridge for Claude Desktop's in-app SDK MCP servers: answers `server/discover`, serves
 * pre-captured manifests, enforces share/dispatcher rewriting, and forwards live calls to Desktop via `mcp_message`.
 */

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const JSONRPC_INTERNAL_ERROR = -32_603;
const MAX_BRIDGE_BODY_BYTES = 4_194_304;
const encoder = new TextEncoder();
const JSON_HEADERS = { "content-type": "application/json" } as const;

interface BridgeState {
  readonly sessions: Map<string, string>;
  readonly dispatching: Map<string, boolean>;
  readonly bridge: SdkBridgeOptions;
  readonly enforcer: StartSessionEnforcer;
  readonly external: ReturnType<typeof createExternalMcpProxy>;
  readonly expectedAuthBytes: Uint8Array;
}

function jsonResponse(body: JsonRecord, headers: Record<string, string> = JSON_HEADERS): Response {
  return new Response(JSON.stringify(body), { status: HTTP_OK, headers });
}

function internalErrorResponse(id: JsonValue | undefined, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code: JSONRPC_INTERNAL_ERROR, message } });
}

function sessionHeadersOf(
  sessions: Map<string, string>,
  serverName: string,
  method: string | undefined,
): Record<string, string> {
  if (method !== "initialize") {
    return { ...JSON_HEADERS };
  }
  const sessionId = sessions.get(serverName) ?? crypto.randomUUID();
  sessions.set(serverName, sessionId);
  return { ...JSON_HEADERS, "mcp-session-id": sessionId };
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

async function forwardPost(
  parsed: JsonRecord,
  method: string | undefined,
  options: { readonly state: BridgeState; readonly serverName: string; readonly signal: AbortSignal },
): Promise<Response> {
  const { state, serverName, signal } = options;
  const undispatched = undispatchedOf(state.bridge, serverName, parsed, state.dispatching);
  if (undispatched.kind === "refused") {
    return jsonResponse(undispatched.reply);
  }
  const prepared = prepareDesktopToolCall(serverName, undispatched.message, state.bridge.hostSessionId);
  if (prepared.kind === "refused") {
    return jsonResponse(prepared.reply);
  }
  if (method === "tools/call" && state.bridge.approveCall !== undefined) {
    const allowed = await state.bridge.approveCall(serverName, prepared.message, { signal });
    if (allowed !== true || signal.aborted) {
      return jsonResponse({
        jsonrpc: "2.0",
        id: parsed.id ?? null,
        result: {
          isError: true,
          content: [{ type: "text", text: "Desktop did not approve this session place." }],
        },
      });
    }
  }
  let reply: JsonRecord | undefined;
  try {
    reply = await state.bridge.forward(serverName, prepared.message);
  } catch (error: unknown) {
    const detail = describeError(error);
    logBridge(state.bridge, `seatd-pipe: MCP forward to ${serverName} failed: ${detail}`);
    return internalErrorResponse(parsed.id, `MCP forward to ${serverName} failed: ${detail}`);
  }
  if (reply === undefined) {
    logBridge(state.bridge, `seatd-pipe: MCP forward to ${serverName} returned no response`);
    return internalErrorResponse(parsed.id, `MCP call to ${serverName} returned no response`);
  }
  const enforced = await state.enforcer.afterCall({ serverName, message: prepared.message, reply });
  const body = enrichForwardedReply(state.bridge, state.dispatching, {
    serverName,
    method,
    body: withDesktopToolReply(serverName, enforced),
  });
  return jsonResponse(body, sessionHeadersOf(state.sessions, serverName, method));
}

async function handlePost(request: Request, state: BridgeState, serverName: string): Promise<Response> {
  const parsed = await readPostJson(request, serverName, state.bridge);
  if (parsed instanceof Response) {
    return parsed;
  }
  const method = stringField(parsed, "method");
  if (method === "server/discover") {
    return jsonResponse({ jsonrpc: "2.0", id: parsed.id ?? null, result: {} });
  }
  const cached = cachedManifestReply(state.bridge, serverName, parsed, state.dispatching);
  const cachedList = recordField(cached, "result");
  if (method === "tools/list" && cachedList !== undefined) {
    state.bridge.onToolsListed?.(serverName, cachedList);
  }
  if (cached !== undefined) {
    return jsonResponse(cached, sessionHeadersOf(state.sessions, serverName, method));
  }
  if (method === "tools/call" && (parsed.id === undefined || parsed.id === null)) {
    return new Response("tools/call needs a request id", { status: HTTP_BAD_REQUEST });
  }
  if (parsed.id === undefined) {
    void state.bridge.forward(serverName, parsed).catch((error: unknown) => {
      logBridge(
        state.bridge,
        `seatd-pipe: MCP notification forward to ${serverName} failed: ${describeError(error)}`,
      );
    });
    return new Response(null, { status: HTTP_ACCEPTED });
  }
  return await forwardPost(parsed, method, { state, serverName, signal: request.signal });
}

async function safeHandlePost(request: Request, state: BridgeState, serverName: string): Promise<Response> {
  try {
    return await handlePost(request, state, serverName);
  } catch (error: unknown) {
    const detail = describeError(error);
    logBridge(state.bridge, `seatd-pipe: MCP bridge POST handler failed for ${serverName}: ${detail}`);
    return internalErrorResponse(null, `MCP bridge error: ${detail}`);
  }
}

function handleFetch(request: Request, state: BridgeState): Promise<Response> | Response {
  if (!isLoopbackHostHeader(request)) {
    return new Response("forbidden", { status: HTTP_FORBIDDEN });
  }
  const { pathname, searchParams } = new URL(request.url);
  if (isWellKnownPath(pathname)) {
    return new Response("not found", { status: HTTP_NOT_FOUND });
  }
  if (!isAuthorized(request, state.expectedAuthBytes)) {
    return new Response("unauthorized", { status: HTTP_UNAUTHORIZED });
  }
  const serverName = serverNameFromPath(pathname);
  const isOff =
    state.bridge.share !== undefined &&
    serverName !== undefined &&
    shareOfServer(state.bridge.share, serverName).isOff;
  if (serverName === undefined || isOff) {
    return new Response("not found", { status: HTTP_NOT_FOUND });
  }
  const routeId = searchParams.get(EXTERNAL_ROUTE_PARAM);
  if (routeId !== null) {
    const upstream = state.bridge.externalHttpOf?.(serverName, routeId);
    if (upstream !== undefined && state.bridge.share !== undefined) {
      return state.external.serve({ request, target: upstream, share: state.bridge.share });
    }
    return new Response("not found", { status: HTTP_NOT_FOUND });
  }
  if (request.method === "DELETE") {
    state.sessions.delete(serverName);
    return new Response(null, { status: HTTP_OK });
  }
  if (request.method === "POST") {
    return safeHandlePost(request, state, serverName);
  }
  return new Response("method not allowed", { status: HTTP_METHOD_NOT_ALLOWED });
}

/** Starts a loopback HTTP server on an ephemeral port bridging `agy`'s MCP calls to Desktop's `sdk` channel. */
function startSdkMcpBridge(bridge: SdkBridgeOptions): Promise<SdkBridgeHandle> {
  const token = randomBearerToken();
  const log =
    bridge.log ??
    ((line: string): void => {
      process.stderr.write(`${line}\n`);
    });
  const state: BridgeState = {
    sessions: new Map(),
    dispatching: new Map(),
    bridge,
    expectedAuthBytes: encoder.encode(`Bearer ${token}`),
    external: createExternalMcpProxy(log),
    enforcer: createStartSessionEnforcer({
      forward: bridge.forward,
      log,
    }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    maxRequestBodySize: MAX_BRIDGE_BODY_BYTES,
    idleTimeout: 0,
    fetch: (request: Request): Promise<Response> | Response => handleFetch(request, state),
  });
  return Promise.resolve({
    urlPrefix: `http://127.0.0.1:${server.port}/mcp`,
    token,
    resetSessions: (): void => {
      state.sessions.clear();
      state.dispatching.clear();
      state.external.clear();
    },
    retainExternalHttp: state.external.retain,
    listedExternalToolsOf: state.external.listedToolsOf,
    close: (): void => {
      state.external.clear();
      state.enforcer.close();
      void server.stop(true).catch((error: unknown) => {
        log(`seatd-pipe: MCP bridge server stop failed: ${String(error)}`);
      });
    },
  });
}

export { startSdkMcpBridge };
