import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  MAX_TOOL_USE_ID_LENGTH,
  type PreparedDesktopCall,
  prepareDesktopToolCall,
  TOOL_USE_ID_META_KEY,
  withApprovedToolUseId,
  withDesktopToolReply,
} from "./acp-desktop-tools.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * Behavior tests for Desktop tool call and session-id refinements (`acp-desktop-tools.policy.ts`).
 */

function refusedReplyOf(prepared: PreparedDesktopCall): JsonRecord {
  if (prepared.kind !== "refused") {
    throw new Error("expected prepared Desktop call to be refused");
  }
  return prepared.reply;
}

test("strips scope on step-only update_plan calls while keeping scope when items are present", () => {
  const stepOnly = prepareDesktopToolCall("ccd_turn", {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "update_plan", arguments: { scope: "continuation", advance: true } },
  });
  expect(stepOnly).toEqual({
    kind: "call",
    message: {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "update_plan", arguments: { advance: true } },
    },
  });

  const withItems = prepareDesktopToolCall("ccd_turn", {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "update_plan",
      arguments: { scope: "first_task", items: [{ content: "Build", status: "in_progress" }] },
    },
  });
  expect(withItems).toEqual({
    kind: "call",
    message: {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "update_plan",
        arguments: { scope: "first_task", items: [{ content: "Build", status: "in_progress" }] },
      },
    },
  });
});

test("refuses bare conversation UUIDs and seat_N ids on Desktop session tools with a local_ hint", () => {
  const bareUuid = "11111111-2222-3333-4444-555555555555";
  const refused = prepareDesktopToolCall("ccd_session_mgmt", {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "get_session", arguments: wireObject([["session_id", bareUuid]]) },
  });
  const reply = refusedReplyOf(refused);
  const result = recordField(reply, "result");
  expect(result?.isError).toBe(true);
  const [first] = arrayField(result, "content").filter(isJsonRecord);
  expect(stringField(first, "text")).toContain("local_<uuid>");

  const refusedSeatId = prepareDesktopToolCall("ccd_pr", {
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "get_status", arguments: wireObject([["session_id", "seat_42"]]) },
  });
  expect(refusedSeatId.kind).toBe("refused");

  const validLocal = prepareDesktopToolCall("ccd_session_mgmt", {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "get_session", arguments: wireObject([["session_id", `local_${bareUuid}`]]) },
  });
  expect(validLocal.kind).toBe("call");
});

test("list_events resolves self to the current Desktop session without rewriting its event cursor", () => {
  const cursor = "11111111-2222-3333-4444-555555555555";
  const host = "local_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const message = {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "list_events",
      arguments: wireObject([
        ["session_id", "self"],
        ["before_uuid", cursor],
      ]),
    },
  };
  expect(prepareDesktopToolCall("ccd_session_mgmt", message, host)).toEqual({
    kind: "call",
    message: {
      ...message,
      params: {
        ...message.params,
        arguments: wireObject([
          ["session_id", host],
          ["before_uuid", cursor],
        ]),
      },
    },
  });
  expect(prepareDesktopToolCall("ccd_session_mgmt", message)).toEqual({ kind: "call", message });
});

test("a Desktop refusal of self never tells the caller to retry with self", () => {
  const reply = {
    id: 13,
    result: { content: [{ type: "text", text: "Session self not found." }], isError: true },
  };
  const [block] = arrayField(
    recordField(withDesktopToolReply("ccd_session_mgmt", reply), "result"),
    "content",
  ).filter(isJsonRecord);
  const message = stringField(block, "text");
  expect(message).toContain("Session self not found");
  expect(message).not.toContain('pass "self"');
});

test("enriches Desktop Session not found error replies while leaving non-error transcript data untouched", () => {
  const enriched = withDesktopToolReply("ccd_session_mgmt", {
    jsonrpc: "2.0",
    id: 11,
    result: {
      content: [{ type: "text", text: "Session demo-feature-coordinator not found." }],
      isError: true,
    },
  });
  const [first] = arrayField(recordField(enriched, "result"), "content").filter(isJsonRecord);
  expect(stringField(first, "text")).toContain("local_<uuid>");

  const nonError = {
    jsonrpc: "2.0",
    id: 12,
    result: {
      content: [{ type: "text", text: "Transcript line quoting: Session foo not found." }],
    },
  };
  expect(withDesktopToolReply("ccd_session_mgmt", nonError)).toEqual(nonError);
});

test("replaces a spoofed tool id and omits an empty metadata object", () => {
  const spoofed = {
    jsonrpc: "2.0",
    id: 21,
    method: "tools/call",
    params: {
      name: "start_session",
      arguments: {},
      _meta: { [TOOL_USE_ID_META_KEY]: "caller-spoof", "trace/id": "keep" },
    },
  };
  expect(withApprovedToolUseId(spoofed, "place_123")).toEqual({
    ...spoofed,
    params: {
      name: "start_session",
      arguments: {},
      _meta: { "trace/id": "keep", [TOOL_USE_ID_META_KEY]: "place_123" },
    },
  });
  expect(withApprovedToolUseId(spoofed, undefined)).toEqual({
    ...spoofed,
    params: {
      name: "start_session",
      arguments: {},
      _meta: { "trace/id": "keep" },
    },
  });

  const onlySpoof = {
    jsonrpc: "2.0",
    id: 22,
    method: "tools/call",
    params: {
      name: "start_session",
      arguments: {},
      _meta: { [TOOL_USE_ID_META_KEY]: "caller-spoof" },
    },
  };
  expect(withApprovedToolUseId(onlySpoof, "")).toEqual({
    ...onlySpoof,
    params: { name: "start_session", arguments: {} },
  });
  expect(withApprovedToolUseId(onlySpoof, "x".repeat(MAX_TOOL_USE_ID_LENGTH + 1))).toEqual({
    ...onlySpoof,
    params: { name: "start_session", arguments: {} },
  });

  const maxLength = "x".repeat(MAX_TOOL_USE_ID_LENGTH);
  expect(withApprovedToolUseId(onlySpoof, maxLength)).toEqual({
    ...onlySpoof,
    params: { name: "start_session", arguments: {}, _meta: { [TOOL_USE_ID_META_KEY]: maxLength } },
  });

  const nonCall = {
    jsonrpc: "2.0",
    id: 23,
    method: "tools/list",
    params: { _meta: { [TOOL_USE_ID_META_KEY]: "leave-alone" } },
  };
  expect(withApprovedToolUseId(nonCall, "place_123")).toBe(nonCall);
});

test("prepareDesktopToolCall strips caller-supplied claudecode/toolUseId while keeping other _meta keys", () => {
  const prepared = prepareDesktopToolCall("ccd_session", {
    jsonrpc: "2.0",
    id: 24,
    method: "tools/call",
    params: {
      name: "start_session",
      arguments: { prompt: "Go" },
      _meta: { [TOOL_USE_ID_META_KEY]: "caller-spoof", "trace/id": "keep" },
    },
  });
  expect(prepared).toEqual({
    kind: "call",
    message: {
      jsonrpc: "2.0",
      id: 24,
      method: "tools/call",
      params: {
        name: "start_session",
        arguments: { prompt: "Go" },
        _meta: { "trace/id": "keep" },
      },
    },
  });
});

test("caller metadata that is no object names no approval and gives way to an approved one", () => {
  const malformed = {
    jsonrpc: "2.0",
    id: 25,
    method: "tools/call",
    params: { name: "start_session", arguments: {}, _meta: "claudecode/toolUseId" },
  };
  expect(withApprovedToolUseId(malformed, undefined)).toBe(malformed);
  expect(withApprovedToolUseId(malformed, "place_123")).toEqual({
    ...malformed,
    params: { name: "start_session", arguments: {}, _meta: { "claudecode/toolUseId": "place_123" } },
  });
});
