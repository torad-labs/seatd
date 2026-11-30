/*
 * Pure HTTP path, Host-header, and Bearer-token checks for `acp-mcp-bridge.adapter.ts`.
 */

const MCP_ROUTE_PREFIX = "/mcp/";
const WELL_KNOWN_PREFIX = "/.well-known/";
const TOKEN_BYTES = 32;
const HEX_PAD = 2;
const HEX_RADIX = 16;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const encoder = new TextEncoder();

function randomBearerToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(HEX_RADIX).padStart(HEX_PAD, "0")).join("");
}

function isWellKnownPath(pathname: string): boolean {
  return pathname.startsWith(WELL_KNOWN_PREFIX);
}

function serverNameFromPath(pathname: string): string | undefined {
  if (!pathname.startsWith(MCP_ROUTE_PREFIX)) {
    return undefined;
  }
  const encoded = pathname.slice(MCP_ROUTE_PREFIX.length);
  if (encoded.length === 0 || encoded.includes("/")) {
    return undefined;
  }
  try {
    return decodeURIComponent(encoded);
  } catch (error: unknown) {
    if (error instanceof URIError) {
      return undefined;
    }
    throw error;
  }
}

function isLoopbackHostHeader(request: Request): boolean {
  const host = request.headers.get("host");
  if (host === null) {
    return true;
  }
  try {
    const parsed = new URL(`http://${host}`);
    return (
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.pathname === "/" &&
      parsed.search === "" &&
      parsed.hash === "" &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return false;
    }
    throw error;
  }
}

function isAuthorized(request: Request, expectedHeaderBytes: Uint8Array): boolean {
  const header = request.headers.get("authorization");
  if (header === null) {
    return false;
  }
  const offered = encoder.encode(header);
  return (
    offered.byteLength === expectedHeaderBytes.byteLength &&
    crypto.timingSafeEqual(offered, expectedHeaderBytes)
  );
}

export { isAuthorized, isLoopbackHostHeader, isWellKnownPath, randomBearerToken, serverNameFromPath };
