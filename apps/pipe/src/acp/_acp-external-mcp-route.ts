import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, stringField } from "./acp-json.policy.ts";

interface Endpoint {
  readonly url: string;
  readonly authorization: string;
}

function endpointOf(frame: JsonRecord): Endpoint {
  const server = arrayField(frame, "mcpServers").find(isJsonRecord);
  const url = stringField(server, "url");
  const authorization = stringField(arrayField(server, "headers").find(isJsonRecord), "value");
  if (url === undefined || authorization === undefined) {
    throw new Error("agy did not get an authenticated MCP registration");
  }
  return { url, authorization };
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

export type { Endpoint };
export { endpointOf, requestAt };
