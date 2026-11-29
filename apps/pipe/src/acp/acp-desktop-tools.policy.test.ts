import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import {
  type PreparedDesktopCall,
  prepareDesktopToolCall,
  withDesktopToolReply,
  withDesktopToolSchemas,
} from "./acp-desktop-tools.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { compactMcpToolsListResult } from "./acp-mcp-schema.policy.ts";
import { BUILT_IN_SHARE, shareOfServer } from "./acp-mcp-share.policy.ts";

/*
 * Behavior tests for Desktop tool schema and session-id refinements (`acp-desktop-tools.policy.ts`).
 */

function refusedReplyOf(prepared: PreparedDesktopCall): JsonRecord {
  if (prepared.kind !== "refused") {
    throw new Error("expected prepared Desktop call to be refused");
  }
  return prepared.reply;
}

function updatePlanManifest(): JsonRecord {
  return {
    tools: [
      wireObject([
        ["name", "update_plan"],
        ["description", "Keep the task list the app shows under your latest message while you work."],
        [
          "inputSchema",
          wireObject([
            ["type", "object"],
            [
              "properties",
              wireObject([
                ["scope", { type: "string", enum: ["first_task", "continuation", "new_task"] }],
                [
                  "items",
                  wireObject([
                    ["type", "array"],
                    [
                      "items",
                      wireObject([
                        ["type", "object"],
                        ["required", ["content", "status"]],
                        [
                          "properties",
                          wireObject([
                            ["content", { type: "string" }],
                            ["status", { type: "string", enum: ["pending", "in_progress", "completed"] }],
                            ["session", { type: "string" }],
                          ]),
                        ],
                      ]),
                    ],
                  ]),
                ],
                ["advance", { type: "boolean" }],
                ["done", { type: "array", items: { type: "integer", exclusiveMinimum: 0 } }],
                ["start", { type: "integer", exclusiveMinimum: 0 }],
              ]),
            ],
          ]),
        ],
      ]),
    ],
  };
}

test("makes scope required in ccd_turn update_plan and keeps its compacted schema typed", () => {
  const normalized = withDesktopToolSchemas("ccd_turn", updatePlanManifest());
  expect(normalized).toBeDefined();
  const server = shareOfServer(BUILT_IN_SHARE, "ccd_turn");
  const compacted = compactMcpToolsListResult(normalized ?? {}, { server, dispatcher: undefined });
  const [tool] = arrayField(compacted, "tools").filter(isJsonRecord);
  const schema = recordField(tool, "inputSchema");
  expect(arrayField(schema, "required")).toEqual(["scope"]);
  expect(recordField(schema, "properties")).toBeDefined();
});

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

  const validBeforeUuid = prepareDesktopToolCall("ccd_session_mgmt", {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: {
      name: "list_events",
      arguments: wireObject([
        ["session_id", "self"],
        ["before_uuid", bareUuid],
      ]),
    },
  });
  expect(validBeforeUuid.kind).toBe("call");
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
