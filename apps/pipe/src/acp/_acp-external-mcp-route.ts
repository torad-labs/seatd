import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import type { AcpMcpServer } from "./acp-mcp-transport.types.ts";

interface Endpoint {
  readonly url: string;
  readonly authorization: string;
}

/** Where `agy` finds the HTTP server registered in the folder it reads. */
function endpointOf(registered: readonly AcpMcpServer[] | undefined): Endpoint {
  const server = registered?.find((candidate) => "url" in candidate);
  const authorization = server?.headers.at(0)?.value;
  if (server === undefined || authorization === undefined) {
    throw new Error("agy did not get an authenticated MCP registration");
  }
  return { url: server.url, authorization };
}

function requestAt(endpoint: Endpoint, method: string, sessionId?: string): Promise<Response> {
  const headers = new Headers({ authorization: endpoint.authorization, "content-type": "application/json" });
  if (sessionId !== undefined) {
    headers.set("mcp-session-id", sessionId);
  }
  return fetch(endpoint.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { protocolVersion: "2025-03-26" } }),
  });
}

/** Sends `body` to the bridge's address `target` as `agy` does, with the bridge's token. */
function postJson(target: string, token: string, body: JsonRecord): Promise<Response> {
  return fetch(target, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The `result` of the JSON-RPC reply a response carries; none when it carries no such reply. */
async function resultOf(response: Response): Promise<JsonRecord | undefined> {
  const reply: unknown = await response.json();
  if (!isJsonRecord(reply)) {
    return undefined;
  }
  return recordField(reply, "result");
}

export type { Endpoint };
export { endpointOf, postJson, requestAt, resultOf };
