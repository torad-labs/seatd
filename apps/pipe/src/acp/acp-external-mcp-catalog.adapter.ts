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

/** The last complete description survives an expired HTTP session on this exact route. It is
 * only for the brief. Tool dispatch, app rendering and resource reads still require the live session. */
function rememberDescription(
  descriptions: Map<RemoteMcpServer, SdkMcpManifest>,
  route: { readonly target: RemoteMcpServer; readonly request: Request },
  session: ExternalSession | undefined,
  status: number,
): void {
  if (route.request.method === "DELETE" || status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN) {
    descriptions.delete(route.target);
  } else if (session?.isReady === true) {
    descriptions.set(route.target, {
      initializeResult: session.initializeResult,
      toolsListResult: session.tools,
    });
  }
}

export { catalogOf, rememberDescription };
