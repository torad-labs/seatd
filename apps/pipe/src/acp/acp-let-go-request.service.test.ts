import { expect, test } from "bun:test";
import { type AgentReply, createFakeAgy } from "./_acp-fake.ts";
import type { JsonRecord } from "./acp.types.ts";
import { refuseLetGo } from "./acp-let-go-request.service.ts";

/*
 * What an `agy` the session has let go is answered on its own connection: its card is cancelled, its question
 * declined, any other request refused; a notification of its own, or a response of its own, is answered by nothing.
 */

const PARSE_ERROR = -32_700;
const METHOD_NOT_FOUND = -32_601;

test.each<[string, JsonRecord, readonly AgentReply[]]>([
  [
    "a card is cancelled",
    { jsonrpc: "2.0", id: 7, method: "session/request_permission", params: {} },
    [{ id: 7, result: { outcome: { outcome: "cancelled" } } }],
  ],
  [
    "a question is declined",
    { jsonrpc: "2.0", id: 8, method: "elicitation/create", params: {} },
    [{ id: 8, result: { action: "cancel" } }],
  ],
  [
    "any other request is refused",
    { jsonrpc: "2.0", id: 9, method: "fs/read_text_file", params: {} },
    [{ id: 9, code: METHOD_NOT_FOUND, message: "Unsupported ACP request method: fs/read_text_file" }],
  ],
  ["a notification is answered by nothing", { jsonrpc: "2.0", method: "session/update", params: {} }, []],
  [
    "a response of its own is answered by nothing",
    { jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "Parse error" } },
    [],
  ],
])("a let-go agy's message: %s", (_name, message, replies) => {
  const agy = createFakeAgy(() => ({ kind: "result", result: {} }));

  refuseLetGo(agy.connection, message);

  expect(agy.replies).toEqual([...replies]);
});
