import type { JsonRecord, JsonValue, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import {
  prepareDesktopToolCall,
  withApprovedToolUseId,
  withArguments,
  withDesktopToolReply,
} from "./acp-desktop-tools.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { createExternalMcpProxy } from "./acp-external-mcp.adapter.ts";
import { isJsonRecord, stringField } from "./acp-json.policy.ts";
import {
  isAuthorized,
  isLoopbackHostHeader,
  isWellKnownPath,
  randomBearerToken,
  serverNameFromPath,
} from "./acp-mcp-bridge-http.policy.ts";
import { cachedManifestReply, servedReplyOf } from "./acp-mcp-bridge-manifest.policy.ts";
import { EXTERNAL_ROUTE_PARAM } from "./acp-mcp-external.policy.ts";
import { EMPTY_SHARE, shareOfServer } from "./acp-mcp-share.policy.ts";
import type { SdkCaller } from "./acp-sdk-bridge.types.ts";

/*
 * Loopback Streamable HTTP bridge for Claude Desktop's in-app SDK MCP servers: answers `server/discover`, serves
 * pre-captured manifests as Desktop gave them, and forwards live calls to Desktop via `mcp_message`, each reply whole.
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
const SESSION_HEADER = "mcp-session-id";

interface BridgeState {
  readonly bridge: SdkBridgeOptions;
  readonly external: ReturnType<typeof createExternalMcpProxy>;
  readonly expectedAuthBytes: Uint8Array;
}

function jsonResponse(body: JsonRecord, headers: Record<string, string> = JSON_HEADERS): Response {
  return new Response(JSON.stringify(body), { status: HTTP_OK, headers });
}

function internalErrorResponse(id: JsonValue | undefined, message: string): Response {
  return jsonResponse({ jsonrpc: "2.0", id: id ?? null, error: { code: JSONRPC_INTERNAL_ERROR, message } });
}

/** A tool's result that says why the call was not run. */
function refusedResponse(id: JsonValue | undefined, text: string): Response {
  return jsonResponse({
    jsonrpc: "2.0",
    id: id ?? null,
    result: { isError: true, content: [{ type: "text", text }] },
  });
}

function logBridge(bridge: SdkBridgeOptions, line: string): void {
  if (bridge.log === undefined) {
    process.stderr.write(`${line}\n`);
  } else {
    bridge.log(line);
  }
}

/** One forward, or the failure detail; the reply is also `undefined` when Desktop said nothing. */
async function forwardOnce(
  bridge: SdkBridgeOptions,
  serverName: string,
  call: { readonly message: JsonRecord; readonly caller: SdkCaller },
): Promise<JsonRecord | undefined | string> {
  try {
    return await bridge.forward(serverName, call.message, call.caller);
  } catch (error: unknown) {
    const detail = describeError(error);
    logBridge(bridge, `seatd-pipe: MCP forward to ${serverName} failed: ${detail}`);
    return `MCP forward to ${serverName} failed: ${detail}`;
  }
}

/** Each `initialize` opens a session of its own: an agent's connections number their messages alike. */
function sessionHeadersOf(method: string | undefined): Record<string, string> {
  if (method !== "initialize") {
    return JSON_HEADERS;
  }
  return { ...JSON_HEADERS, [SESSION_HEADER]: crypto.randomUUID() };
}

function callerOf(request: Request): SdkCaller {
  return { session: request.headers.get(SESSION_HEADER) ?? undefined, signal: request.signal };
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
  options: { readonly state: BridgeState; readonly serverName: string; readonly caller: SdkCaller },
): Promise<Response> {
  const { state, serverName, caller } = options;
  const { signal } = caller;
  // Refused before anyone is asked about it: Desktop could not run the call as `agy` made it.
  const asMade = prepareDesktopToolCall(serverName, parsed, state.bridge.hostSessionId);
  if (asMade.kind === "refused") {
    return jsonResponse(asMade.reply);
  }
  const observe = state.bridge.observeAppCall?.(serverName, parsed);
  let rpc = parsed;
  let toolUseId: string | undefined;
  if (method === "tools/call" && state.bridge.approveCall !== undefined) {
    const decision = await state.bridge.approveCall(serverName, parsed, { signal });
    if (signal.aborted) {
      return refusedResponse(parsed.id, "Session approval cancelled: the caller disconnected.");
    }
    if (typeof decision === "string") {
      return refusedResponse(parsed.id, decision);
    }
    if (decision !== true) {
      ({ toolUseId } = decision);
      rpc = withArguments(parsed, decision.input);
    }
  }
  const prepared = prepareDesktopToolCall(serverName, rpc, state.bridge.hostSessionId);
  if (prepared.kind === "refused") {
    return jsonResponse(prepared.reply);
  }
  const reply = await forwardOnce(state.bridge, serverName, {
    message: withApprovedToolUseId(prepared.message, toolUseId),
    caller,
  });
  if (typeof reply === "string") {
    return internalErrorResponse(parsed.id, reply);
  }
  if (reply === undefined) {
    logBridge(state.bridge, `seatd-pipe: MCP forward to ${serverName} returned no response`);
    return internalErrorResponse(parsed.id, `MCP call to ${serverName} returned no response`);
  }
  const body = servedReplyOf(state.bridge, {
    serverName,
    rpc: parsed,
    reply: withDesktopToolReply(serverName, reply),
  });
  if (!signal.aborted) {
    observe?.(body);
  }
  return jsonResponse(body, sessionHeadersOf(method));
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
  const cached = cachedManifestReply(state.bridge, serverName, parsed);
  if (cached !== undefined) {
    const body = servedReplyOf(state.bridge, { serverName, rpc: parsed, reply: cached });
    return jsonResponse(body, sessionHeadersOf(method));
  }
  if (method === "tools/call" && (parsed.id === undefined || parsed.id === null)) {
    return new Response("tools/call needs a request id", { status: HTTP_BAD_REQUEST });
  }
  if (parsed.id === undefined) {
    void state.bridge.forward(serverName, parsed, callerOf(request)).catch((error: unknown) => {
      logBridge(
        state.bridge,
        `seatd-pipe: MCP notification forward to ${serverName} failed: ${describeError(error)}`,
      );
    });
    return new Response(null, { status: HTTP_ACCEPTED });
  }
  return await forwardPost(parsed, method, { state, serverName, caller: callerOf(request) });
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
    serverName !== undefined && shareOfServer(state.bridge.share ?? EMPTY_SHARE, serverName).isOff;
  if (serverName === undefined || isOff) {
    return new Response("not found", { status: HTTP_NOT_FOUND });
  }
  const routeId = searchParams.get(EXTERNAL_ROUTE_PARAM);
  if (routeId !== null) {
    const upstream = state.bridge.externalHttpOf?.(serverName, routeId);
    if (upstream !== undefined) {
      return state.external.serve({ request, target: upstream });
    }
    return new Response("not found", { status: HTTP_NOT_FOUND });
  }
  if (request.method === "DELETE") {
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
    bridge,
    expectedAuthBytes: encoder.encode(`Bearer ${token}`),
    external: createExternalMcpProxy(log, bridge.observeAppCall),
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
      state.external.clear();
    },
    retainExternalHttp: state.external.retain,
    readExternalResource: state.external.readResource,
    externalDescriptionOf: state.external.descriptionOf,
    listedExternalToolsOf: state.external.listedToolsOf,
    initializedExternalOf: state.external.initializedOf,
    close: (): void => {
      state.external.clear();
      // What was refused as the session closed is still told to its caller: only new calls are turned away.
      void server.stop().catch((error: unknown) => {
        log(`seatd-pipe: MCP bridge server stop failed: ${String(error)}`);
      });
    },
  });
}

export { startSdkMcpBridge };
