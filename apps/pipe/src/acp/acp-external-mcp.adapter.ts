import type { JsonRecord, RemoteMcpServer, SdkBridgeOptions, SdkMcpManifest } from "./acp.types.ts";
import { catalogOf, rememberDescription } from "./acp-external-mcp-catalog.adapter.ts";
import {
  type ExternalSession,
  errorFor,
  relay,
  SESSION_HEADER,
  sendUpstream,
  upstreamFailure,
  withSession,
} from "./acp-external-mcp-http.adapter.ts";
import { observeMcpRpc, readMcpRpc } from "./acp-external-mcp-response.adapter.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * The bridge's proxy for an external Streamable HTTP MCP server the person's share routes through it
 * (`bridgeHttp`): the agent reaches the server on the loopback with the bridge's bearer, and the server's own
 * headers go only to the server. What the server says of itself and its tools passes through whole.
 */

const PAGE_TIMEOUT_MS = 60_000;
const CLEANUP_MS = 5000;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_METHOD_NOT_ALLOWED = 405;
const HTTP_BAD_GATEWAY = 502;

async function initializeExternal(
  session: ExternalSession,
  rpc: JsonRecord,
  signal: AbortSignal,
): Promise<Response> {
  const response = await sendUpstream(session, "POST", signal, { rpc });
  if (!response.ok) {
    return upstreamFailure(response, rpc.id);
  }
  session.sessionId = response.headers.get(SESSION_HEADER) ?? undefined;
  const reply = await readMcpRpc(response, rpc.id);
  if (reply === undefined) {
    return errorFor(rpc.id, "MCP upstream did not answer initialize");
  }
  const result = recordField(reply, "result");
  if (result === undefined) {
    return Response.json(reply);
  }
  session.protocolVersion = stringField(result, "protocolVersion");
  const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
  const initialized = await sendUpstream(session, "POST", signal, { rpc: notification });
  if (!initialized.ok) {
    return upstreamFailure(initialized, rpc.id);
  }
  await initialized.body?.cancel();
  if (recordField(recordField(result, "capabilities"), "tools") !== undefined) {
    const catalog = await catalogOf(session, signal);
    if (catalog instanceof Response) {
      return upstreamFailure(catalog, rpc.id);
    }
    session.tools = catalog;
  }
  session.initializeResult = result;
  const welcome = withSession(session, reply);
  session.isReady = true;
  return welcome;
}

async function handleExternalPost(
  session: ExternalSession,
  rpc: JsonRecord,
  signal: AbortSignal,
): Promise<Response> {
  const method = stringField(rpc, "method");
  if (method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }
  if (method === "tools/list") {
    if (session.listedTools !== undefined || session.tools === undefined) {
      const catalog = await catalogOf(session, signal);
      if (catalog instanceof Response) {
        return upstreamFailure(catalog, rpc.id);
      }
      session.tools = catalog;
    }
    const response = withSession(session, { jsonrpc: "2.0", id: rpc.id, result: session.tools });
    session.listedTools = session.tools;
    return response;
  }
  const response = await sendUpstream(session, "POST", signal, { rpc });
  if (response.status === HTTP_NOT_FOUND) {
    return upstreamFailure(response, rpc.id);
  }
  return relay(response);
}

type McpLog = (line: string) => void;

// Exception messages from fetch and JSON parsing can include configured endpoints or headers.
function failureKind(
  error: unknown,
): "invalid JSON" | "request timed out" | "transport failed" | "request did not complete" {
  if (error instanceof SyntaxError) {
    return "invalid JSON";
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "request timed out";
  }
  if (error instanceof TypeError) {
    return "transport failed";
  }
  return "request did not complete";
}

function closeSession(session: ExternalSession, log: McpLog): void {
  session.controller.abort();
  if (session.sessionId !== undefined) {
    void sendUpstream(session, "DELETE", AbortSignal.timeout(CLEANUP_MS))
      .then(async (response) => {
        await response.body?.cancel();
      })
      .catch((error: unknown): void => {
        log(`seatd-pipe: external MCP session close: ${failureKind(error)}`);
      });
    session.sessionId = undefined;
  }
}

interface ExternalRoute {
  readonly request: Request;
  readonly target: RemoteMcpServer;
}

type ExternalSessions = Map<RemoteMcpServer, ExternalSession>;

async function existingResponse(
  session: ExternalSession,
  request: Request,
  options: { readonly rpc: JsonRecord | undefined; readonly signal: AbortSignal },
): Promise<Response> {
  const { rpc, signal } = options;
  if (rpc !== undefined) {
    return handleExternalPost(session, rpc, signal);
  }
  if (request.method === "GET" || request.method === "DELETE") {
    const response = await sendUpstream(session, request.method, signal, { request });
    if (response.status === HTTP_NOT_FOUND) {
      return upstreamFailure(response, undefined);
    }
    return relay(response);
  }
  return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED });
}

async function serveExisting(
  route: ExternalRoute,
  session: ExternalSession,
  rpc: JsonRecord | undefined,
  sessions: ExternalSessions,
): Promise<Response> {
  const { request, target } = route;
  const isDelete = request.method === "DELETE";
  let { signal } = request;
  if (!isDelete) {
    signal = AbortSignal.any([signal, session.controller.signal]);
  }
  const response = await existingResponse(session, request, { rpc, signal });
  if ((response.status === HTTP_NOT_FOUND || (isDelete && response.ok)) && sessions.get(target) === session) {
    sessions.delete(target);
    session.controller.abort();
  }
  return response;
}

async function serveExternal(
  route: ExternalRoute,
  sessions: ExternalSessions,
  rpc: JsonRecord | undefined,
  log: McpLog,
): Promise<Response> {
  const { request, target } = route;
  const method = stringField(rpc, "method");
  if (method === "server/discover") {
    return Response.json({ jsonrpc: "2.0", id: rpc?.id, result: {} });
  }
  const existing = sessions.get(target);
  if (rpc !== undefined && method === "initialize") {
    if (existing !== undefined) {
      closeSession(existing, log);
    }
    const session: ExternalSession = {
      target,
      controller: new AbortController(),
      isReady: false,
    };
    sessions.set(target, session);
    const signal = AbortSignal.any([request.signal, session.controller.signal]);
    try {
      return await initializeExternal(session, rpc, signal);
    } finally {
      if (!session.isReady) {
        if (sessions.get(target) === session) {
          sessions.delete(target);
        }
        closeSession(session, log);
      }
    }
  }
  if (existing?.isReady !== true || request.headers.get(SESSION_HEADER) !== (existing.sessionId ?? null)) {
    return errorFor(rpc?.id, "MCP session not found", HTTP_NOT_FOUND);
  }
  return serveExisting(route, existing, rpc, sessions);
}

function createExternalMcpProxy(
  log: McpLog,
  observeCall?: SdkBridgeOptions["observeAppCall"],
): {
  serve(route: ExternalRoute): Promise<Response>;
  readResource(target: RemoteMcpServer, rpc: JsonRecord): Promise<JsonRecord | undefined>;
  descriptionOf(target: RemoteMcpServer): SdkMcpManifest | undefined;
  listedToolsOf(target: RemoteMcpServer): JsonRecord | undefined;
  /** What the server's `initialize` answered on this route, its `instructions` among it. */
  initializedOf(target: RemoteMcpServer): JsonRecord | undefined;
  clear(): void;
  retain(targets: ReadonlySet<RemoteMcpServer>): void;
} {
  const sessions: ExternalSessions = new Map();
  const descriptions = new Map<RemoteMcpServer, SdkMcpManifest>();
  return {
    readResource: async (target: RemoteMcpServer, rpc: JsonRecord): Promise<JsonRecord | undefined> => {
      const session = sessions.get(target);
      if (session?.isReady !== true || rpc.method !== "resources/read") {
        return undefined;
      }
      const signal = AbortSignal.any([session.controller.signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)]);
      try {
        const response = await sendUpstream(session, "POST", signal, { rpc });
        if (!response.ok) {
          await response.body?.cancel();
          return undefined;
        }
        return await readMcpRpc(response, rpc.id);
      } catch (error: unknown) {
        log(`seatd-pipe: external MCP resource: ${failureKind(error)}`);
        return undefined;
      }
    },
    descriptionOf: (target: RemoteMcpServer) => descriptions.get(target),
    listedToolsOf: (target: RemoteMcpServer) => sessions.get(target)?.listedTools,
    initializedOf: (target: RemoteMcpServer) => sessions.get(target)?.initializeResult,
    serve: async (route: ExternalRoute): Promise<Response> => {
      const { request } = route;
      let rpc: JsonRecord | undefined;
      try {
        if (request.method === "POST") {
          const value: unknown = await request.json();
          if (!isJsonRecord(value)) {
            return errorFor(undefined, "Expected an MCP JSON-RPC object", HTTP_BAD_REQUEST);
          }
          rpc = value;
        }
        const observe = rpc && observeCall?.(route.target.name, rpc, { target: route.target });
        const response = await serveExternal(route, sessions, rpc, log);
        rememberDescription(descriptions, route, sessions.get(route.target), response.status);
        if (observe !== undefined && !request.signal.aborted) {
          return observeMcpRpc(response, rpc?.id, { observe, log });
        }
        return response;
      } catch (error: unknown) {
        log(`seatd-pipe: external MCP request: ${failureKind(error)}`);
        return errorFor(rpc?.id, "External MCP request did not complete", HTTP_BAD_GATEWAY);
      }
    },
    retain: (targets: ReadonlySet<RemoteMcpServer>): void => {
      for (const target of descriptions.keys()) {
        if (!targets.has(target)) {
          descriptions.delete(target);
        }
      }
      for (const [target, session] of sessions) {
        if (!targets.has(target)) {
          sessions.delete(target);
          closeSession(session, log);
        }
      }
    },
    clear: (): void => {
      for (const session of sessions.values()) {
        closeSession(session, log);
      }
      descriptions.clear();
      sessions.clear();
    },
  };
}

export { createExternalMcpProxy };
