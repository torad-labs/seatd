import type { JsonRecord, JsonValue, RemoteMcpServer } from "./acp.types.ts";

const SESSION_HEADER = "mcp-session-id";
const VERSION_HEADER = "mcp-protocol-version";
const EVENT_HEADER = "last-event-id";
const JSON_TYPE = "application/json";
const SSE_TYPE = "text/event-stream";
const MCP_ACCEPT = `${JSON_TYPE}, ${SSE_TYPE}`;

interface ExternalSession {
  readonly target: RemoteMcpServer;
  readonly controller: AbortController;
  sessionId?: string | undefined;
  protocolVersion?: string | undefined;
  initializeResult?: JsonRecord | undefined;
  tools?: JsonRecord | undefined;
  listedTools?: JsonRecord | undefined;
  isReady: boolean;
}

function errorFor(id: JsonValue | undefined, message: string, status = 200): Response {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code: -32_603, message } }, { status });
}

function upstreamHeaders(session: ExternalSession, request?: Request): Headers {
  const headers = new Headers();
  for (const { name, value } of session.target.headers) {
    headers.set(name, value);
  }
  headers.set("accept", MCP_ACCEPT);
  headers.delete("content-type");
  headers.delete(SESSION_HEADER);
  headers.delete(VERSION_HEADER);
  if (session.sessionId !== undefined) {
    headers.set(SESSION_HEADER, session.sessionId);
  }
  if (session.protocolVersion !== undefined) {
    headers.set(VERSION_HEADER, session.protocolVersion);
  }
  const lastEvent = request?.headers.get(EVENT_HEADER);
  if (lastEvent !== undefined && lastEvent !== null) {
    headers.set(EVENT_HEADER, lastEvent);
  }
  return headers;
}

function sendUpstream(
  session: ExternalSession,
  method: string,
  signal: AbortSignal,
  options?: { readonly request?: Request; readonly rpc?: JsonRecord },
): Promise<Response> {
  const init: RequestInit = {
    method,
    signal,
    redirect: "manual",
  };
  const headers = upstreamHeaders(session, options?.request);
  if (method === "GET") {
    headers.set("accept", SSE_TYPE);
  }
  if (options?.rpc !== undefined) {
    headers.set("content-type", JSON_TYPE);
    init.body = JSON.stringify(options.rpc);
  }
  return fetch(session.target.url, { ...init, headers });
}

function relay(response: Response): Response {
  const headers = new Headers();
  for (const key of ["content-type", SESSION_HEADER]) {
    const value = response.headers.get(key);
    if (value !== null) {
      headers.set(key, value);
    }
  }
  return new Response(response.body, { status: response.status, headers });
}

function withSession(session: ExternalSession, message: JsonRecord): Response {
  const headers = new Headers();
  if (session.sessionId !== undefined) {
    headers.set(SESSION_HEADER, session.sessionId);
  }
  return Response.json(message, { headers });
}

/** Preserves the upstream HTTP status without relaying a diagnostic body that may quote credentials. */
async function upstreamFailure(response: Response, id: JsonValue | undefined): Promise<Response> {
  await response.body?.cancel();
  return errorFor(id, `MCP upstream returned HTTP ${response.status}`, response.status);
}

export type { ExternalSession };
export { errorFor, relay, SESSION_HEADER, sendUpstream, upstreamFailure, withSession };
