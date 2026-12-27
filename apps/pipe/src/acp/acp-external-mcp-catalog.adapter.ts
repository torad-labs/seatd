import type { JsonRecord, JsonValue, RemoteMcpServer, SdkMcpManifest } from "./acp.types.ts";
import { type ExternalSession, sendUpstream } from "./acp-external-mcp-http.adapter.ts";
import { readMcpRpc } from "./acp-external-mcp-response.adapter.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";

const MAX_CATALOG_BYTES = 4_194_304;
const MAX_CATALOG_PAGES = 128;

interface Catalog {
  readonly tools: JsonValue[];
  readonly seenCursors: Set<string>;
  bytes: number;
}

async function collectPage(
  session: ExternalSession,
  signal: AbortSignal,
  catalog: Catalog,
  cursor?: string,
): Promise<JsonRecord | Response> {
  const rpc = { jsonrpc: "2.0", id: crypto.randomUUID(), method: "tools/list", params: { cursor } };
  const response = await sendUpstream(session, "POST", signal, { rpc });
  if (!response.ok) {
    return response;
  }
  const result = recordField(await readMcpRpc(response, rpc.id), "result");
  if (!Array.isArray(result?.tools)) {
    throw new Error("MCP upstream did not list its tools");
  }
  for (const tool of arrayField(result, "tools")) {
    catalog.bytes += JSON.stringify(tool).length + 1;
    if (catalog.bytes > MAX_CATALOG_BYTES) {
      throw new Error("MCP upstream catalog exceeds the bridge frame limit");
    }
    catalog.tools.push(tool);
  }
  const next = stringField(result, "nextCursor");
  if (next === undefined || next.length === 0) {
    return { tools: catalog.tools };
  }
  if (catalog.seenCursors.has(next) || catalog.seenCursors.size === MAX_CATALOG_PAGES - 1) {
    throw new Error("MCP upstream could not complete tool pagination");
  }
  catalog.seenCursors.add(next);
  return collectPage(session, signal, catalog, next);
}

function catalogOf(session: ExternalSession, signal: AbortSignal): Promise<JsonRecord | Response> {
  return collectPage(session, signal, { bytes: 0, tools: [], seenCursors: new Set() });
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

/** Only a live session authorizes calls and resources. Its complete description can survive expiry
 * on the same route. A denied handshake, an explicit close or a changed route removes that description. */
class ExternalSessions extends Map<RemoteMcpServer, ExternalSession> {
  readonly descriptions = new Map<RemoteMcpServer, SdkMcpManifest>();

  observe(session: ExternalSession, method: string, response: Response): void {
    const { target } = session;
    if (this.get(target) !== session) {
      return;
    }
    const denied = response.status === HTTP_UNAUTHORIZED || response.status === HTTP_FORBIDDEN;
    const removed = method === "DELETE" && response.ok;
    if (denied || removed) {
      this.descriptions.delete(target);
    }
    if (denied || removed || response.status === HTTP_NOT_FOUND) {
      this.delete(target);
      session.controller.abort();
      return;
    }
    if (session.isReady && response.ok && (method === "initialize" || method === "tools/list")) {
      this.descriptions.set(target, {
        initializeResult: session.initializeResult,
        toolsListResult: session.tools,
      });
    }
  }
}

export { catalogOf, ExternalSessions };
