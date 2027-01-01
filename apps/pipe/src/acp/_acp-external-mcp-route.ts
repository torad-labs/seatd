import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField } from "./acp-json.policy.ts";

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

export { postJson, resultOf };
