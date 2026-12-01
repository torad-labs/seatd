import type { JsonRecord, JsonValue } from "./acp.types.ts";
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
  if (result === undefined) {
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

export { catalogOf };
