import { createWebAccessStore, type WebAccessStore } from "../control/web-access.memory.ts";
import { startWebControl } from "../control/web-control-server.adapter.ts";
import { openBrowserBridge } from "./browser-bridge.adapter.ts";
import type { BrowserPeer, GatewayOptions, RunningGateway } from "./gateway.types.ts";
import { MAX_BROWSER_MESSAGE_BYTES, MAX_BROWSER_OUTBOUND_BYTES } from "./web-limits.policy.ts";

const CREDENTIAL_BYTES = 32;
const HEXADECIMAL_RADIX = 16;
const HEXADECIMAL_BYTE_CHARACTERS = 2;
const MAX_HTTP_BODY_BYTES = 4096;
const MAX_BROWSER_PEERS = 128;
const WS_IDLE_SECONDS = 120;
const CLOSE_UNSUPPORTED = 1003;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_FAILURE = 500;
const HTTP_UNAVAILABLE = 503;
const DOCUMENT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const DOCUMENT_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": DOCUMENT_CSP,
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

interface RequestContext {
  readonly rootDir: string;
  readonly publicOrigin: string;
  readonly access: WebAccessStore;
  readonly peers: Set<Bun.ServerWebSocket<BrowserPeer>>;
  readonly pageRoute: string;
  pageHtml: string | undefined;
}

function createCredential(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(CREDENTIAL_BYTES)), (byte) =>
    byte.toString(HEXADECIMAL_RADIX).padStart(HEXADECIMAL_BYTE_CHARACTERS, "0"),
  ).join("");
}
function isEqualCredential(candidate: string, expected: string): boolean {
  const encoder = new TextEncoder();
  return crypto.timingSafeEqual(encoder.encode(candidate), encoder.encode(expected));
}
function respondJson(payload: unknown, status = HTTP_OK): Response {
  return Response.json(payload, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
function readBearer(request: Request): string {
  const authorization = request.headers.get("Authorization") ?? "";
  if (authorization.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length);
  }
  return "";
}
function readWebSocketCredential(request: Request): string {
  const protocols = (request.headers.get("Sec-WebSocket-Protocol") ?? "")
    .split(",")
    .map((name) => name.trim());
  if (!protocols.includes("seatd-v1")) {
    return "";
  }
  const credentials = protocols.filter((name) => name.startsWith("seatd-session."));
  if (credentials.length !== 1) {
    return "";
  }
  return credentials[0]?.slice("seatd-session.".length) ?? "";
}
async function exchangeInvitation(request: Request, context: RequestContext): Promise<Response> {
  if (request.headers.get("Origin") !== context.publicOrigin) {
    return respondJson({ reason: "Origin refused" }, HTTP_FORBIDDEN);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return respondJson({ reason: "Invalid invitation" }, HTTP_BAD_REQUEST);
    }
    throw error;
  }
  if (typeof body !== "object" || body === null || !("code" in body) || typeof body.code !== "string") {
    return respondJson({ reason: "Invalid invitation" }, HTTP_BAD_REQUEST);
  }
  const session = context.access.exchange(body.code);
  if (session === undefined) {
    return respondJson({ reason: "Invitation expired, already used or revoked" }, HTTP_UNAUTHORIZED);
  }
  return respondJson(session);
}
function readSession(request: Request, context: RequestContext): Response {
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== context.publicOrigin) {
    return respondJson({ reason: "Origin refused" }, HTTP_FORBIDDEN);
  }
  const grant = context.access.authenticate(readBearer(request));
  if (grant === undefined) {
    return respondJson({ reason: "Session expired or revoked" }, HTTP_UNAUTHORIZED);
  }
  return respondJson(grant);
}
function deleteSession(request: Request, context: RequestContext): Response {
  if (request.headers.get("Origin") !== context.publicOrigin) {
    return respondJson({ reason: "Origin refused" }, HTTP_FORBIDDEN);
  }
  if (!context.access.revokeSession(readBearer(request))) {
    return respondJson({ reason: "Session expired or revoked" }, HTTP_UNAUTHORIZED);
  }
  return respondJson({ revoked: true });
}
function upgradeBrowser(
  request: Request,
  server: Bun.Server<BrowserPeer>,
  context: RequestContext,
): Response | undefined {
  const credential = readWebSocketCredential(request);
  const grant = context.access.authenticate(credential);
  if (request.headers.get("Origin") !== context.publicOrigin || grant === undefined) {
    return respondJson({ reason: "Browser connection refused" }, HTTP_FORBIDDEN);
  }
  if (context.peers.size >= MAX_BROWSER_PEERS) {
    return respondJson({ reason: "Too many browser connections" }, HTTP_UNAVAILABLE);
  }
  if (
    server.upgrade(request, {
      headers: { "Sec-WebSocket-Protocol": "seatd-v1" },
      data: { credential, grant, rootDir: context.rootDir, access: context.access, bridge: undefined },
    })
  ) {
    return undefined;
  }
  return respondJson({ reason: "WebSocket upgrade required" }, HTTP_BAD_REQUEST);
}
function internalPageUrl(server: Bun.Server<BrowserPeer>, pageRoute: string): URL {
  let target = server.hostname ?? "127.0.0.1";
  if (target === "0.0.0.0") {
    target = "127.0.0.1";
  } else if (target === "::" || target === "[::]") {
    target = "[::1]";
  } else if (target.includes(":") && !target.startsWith("[")) {
    target = `[${target}]`;
  }
  return new URL(pageRoute, `http://${target}:${server.port}`);
}

async function serveDocument(server: Bun.Server<BrowserPeer>, context: RequestContext): Promise<Response> {
  if (context.pageHtml === undefined) {
    const rendered = await fetch(internalPageUrl(server, context.pageRoute));
    if (!rendered.ok) {
      return respondJson({ reason: "Gateway page unavailable" }, HTTP_FAILURE);
    }
    context.pageHtml = await rendered.text();
  }
  return new Response(context.pageHtml, { status: HTTP_OK, headers: DOCUMENT_HEADERS });
}

async function dispatchRequest(
  request: Request,
  server: Bun.Server<BrowserPeer>,
  context: RequestContext,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (url.pathname === "/" && request.method === "GET") {
    return await serveDocument(server, context);
  }
  if (url.search !== "") {
    return respondJson({ reason: "Query parameters are not accepted" }, HTTP_BAD_REQUEST);
  }
  if (url.pathname === "/api/pair" && request.method === "POST") {
    return await exchangeInvitation(request, context);
  }
  if (url.pathname === "/api/session" && request.method === "GET") {
    return readSession(request, context);
  }
  if (url.pathname === "/api/session" && request.method === "DELETE") {
    return deleteSession(request, context);
  }
  if (url.pathname === "/api/terminal" && request.method === "GET") {
    return upgradeBrowser(request, server, context);
  }
  return respondJson({ reason: "Not found" }, HTTP_NOT_FOUND);
}
function validateOrigin(publicOrigin: string): string {
  const parsed = new URL(publicOrigin);
  if (parsed.origin !== publicOrigin || !["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("publicOrigin must be one exact HTTP(S) origin without a path");
  }
  const isLoopback = ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopback) {
    throw new Error("Remote browser access requires an HTTPS publicOrigin");
  }
  return parsed.origin;
}
function createWebSocketHandlers(
  peers: Set<Bun.ServerWebSocket<BrowserPeer>>,
): Bun.WebSocketHandler<BrowserPeer> {
  return {
    maxPayloadLength: MAX_BROWSER_MESSAGE_BYTES,
    backpressureLimit: MAX_BROWSER_OUTBOUND_BYTES,
    closeOnBackpressureLimit: true,
    idleTimeout: WS_IDLE_SECONDS,
    sendPings: true,
    perMessageDeflate: false,
    open(browser: Bun.ServerWebSocket<BrowserPeer>): void {
      peers.add(browser);
      browser.data.bridge = openBrowserBridge(browser);
    },
    message(browser: Bun.ServerWebSocket<BrowserPeer>, message: string | Uint8Array): void {
      if (typeof message === "string") {
        browser.close(CLOSE_UNSUPPORTED, "Protocol 1 requires binary frames");
      } else {
        browser.data.bridge?.receive(message);
      }
    },
    drain(browser: Bun.ServerWebSocket<BrowserPeer>): void {
      browser.data.bridge?.resume();
    },
    close(browser: Bun.ServerWebSocket<BrowserPeer>): void {
      peers.delete(browser);
      browser.data.bridge?.close();
    },
  };
}

/** HTTP: POST /api/pair {code}, GET/DELETE /api/session (Bearer). WebSocket: /api/terminal. */
export async function startGateway(options: GatewayOptions): Promise<RunningGateway> {
  const publicOrigin = validateOrigin(options.publicOrigin);
  const access = createWebAccessStore({
    now: () => Date.now(),
    credential: createCredential,
    isEqualCredential,
  });
  const peers = new Set<Bun.ServerWebSocket<BrowserPeer>>();
  const pageRoute = `/.seatd-page-${createCredential()}`;
  const context: RequestContext = {
    rootDir: options.rootDir,
    publicOrigin,
    access,
    peers,
    pageRoute,
    pageHtml: undefined,
  };
  const control = await startWebControl({
    rootDir: options.rootDir,
    hostname: options.hostname,
    port: options.port,
    publicOrigin,
    access,
  });
  let server: Bun.Server<BrowserPeer>;
  try {
    server = Bun.serve<BrowserPeer>({
      hostname: options.hostname,
      port: options.port,
      development: false,
      maxRequestBodySize: MAX_HTTP_BODY_BYTES,
      routes: { [pageRoute]: options.page },
      fetch: (request: Request, listener: Bun.Server<BrowserPeer>): Promise<Response | undefined> =>
        dispatchRequest(request, listener, context),
      websocket: createWebSocketHandlers(peers),
      error: (): Response => respondJson({ reason: "Gateway request failed" }, HTTP_FAILURE),
    });
  } catch (error) {
    await control.stop();
    throw error;
  }
  return {
    port: server.port ?? options.port,
    async stop(): Promise<void> {
      access.revoke();
      await server.stop(true);
      await control.stop();
    },
  };
}
