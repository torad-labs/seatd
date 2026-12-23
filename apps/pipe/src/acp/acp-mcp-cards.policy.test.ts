import { expect, test } from "bun:test";
import type { JsonValue } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

/*
 * `agy` calls a declared MCP tool directly as `mcp_<server>_<tool>`, most often a Desktop one; Desktop only knows it as
 * `mcp__<server>__<tool>`. Until the session's server names were used, such a call was drawn under `agy`'s own name.
 */

const SERVERS = ["ccd_session", "ccd_session_mgmt", "Claude Browser", "team-memory"];

test("only a declared server turns an MCP name into an action card, even with delegation-like arguments", () => {
  const input = wireObject([
    ["session_id", "self"],
    ["Prompt", "x"],
    ["Role", "caption"],
    ["extra", "k"],
  ]);
  const call = {
    toolCallId: "call-1",
    name: "mcp_ccd_session_mgmt_get_session",
    title: "Run mcp_ccd_session_mgmt_get_session",
    kind: "other",
    rawInput: { ...input, toolSummary: "Inspect this session" },
  };
  expect(toolCardOf(call, ["ccd_turn"])).toEqual({
    name: call.name,
    input: call.rawInput,
    title: call.title,
    trackedTask: undefined,
  });
  expect(toolCardOf({ name: call.name, rawInput: {} }).name).toBe(call.name);
  expect(
    toolCardOf({ name: "mcp_unlisted_render_caption", kind: "other", title: "fixture", rawInput: {} }, [
      "ccd_turn",
    ]),
  ).toEqual({
    name: "mcp_unlisted_render_caption",
    input: {},
    title: "fixture",
    trackedTask: undefined,
  });
  expect(toolCardOf(call, SERVERS)).toEqual({
    name: "mcp__ccd_session_mgmt__get_session",
    input,
    title: "Inspect this session",
    trackedTask: undefined,
    mcpServerName: "ccd_session_mgmt",
  });
  expect(toolCardOf({ name: "mcp_ccd_session_start_session", rawInput: {} }, SERVERS).name).toBe(
    "mcp__ccd_session__start_session",
  );
  expect(toolCardOf({ name: "mcp_team-memory_recall", rawInput: {} }, SERVERS).name).toBe(
    "mcp__team-memory__recall",
  );
});

test("a normalized server alias matches unless its exact spelling is also present, regardless of order", () => {
  const card = toolCardOf(
    {
      name: "mcp_Claude_Browser_navigate",
      rawInput: wireObject([
        ["url", "https://example.test/"],
        ["toolSummary", "Open the preview"],
      ]),
    },
    SERVERS,
  );
  expect(card).toEqual({
    name: "mcp__Claude_Browser__navigate",
    input: wireObject([["url", "https://example.test/"]]),
    title: "Open the preview",
    trackedTask: undefined,
    mcpServerName: "Claude_Browser",
  });
  for (const servers of [
    ["Claude Browser", "Claude_Browser"],
    ["Claude_Browser", "Claude Browser"],
  ]) {
    expect(toolCardOf({ name: "mcp_Claude_Browser_navigate", rawInput: {} }, servers)).toMatchObject({
      name: "mcp__Claude_Browser__navigate",
      title: "Claude_Browser/navigate",
    });
  }
});

function indirect(server: string, tool: string, args: JsonValue): ReturnType<typeof toolCardOf> {
  return toolCardOf({
    name: "call_mcp_tool",
    rawInput: wireObject([
      ["ServerName", server],
      ["ToolName", tool],
      ["Arguments", args],
    ]),
  });
}

test("call_mcp_tool preserves the title and renders object and JSON arguments identically", () => {
  const titled = toolCardOf({
    toolCallId: "call-mcp-1",
    name: "call_mcp_tool",
    title: "Start linked session",
    rawInput: wireObject([
      ["ServerName", "ccd_session"],
      ["ToolName", "start_session"],
      ["Arguments", { title: "Audit", prompt: "Inspect logs" }],
    ]),
  });
  expect(titled).toEqual({
    name: "mcp__ccd_session__start_session",
    input: { title: "Audit", prompt: "Inspect logs" },
    title: "Start linked session",
    trackedTask: undefined,
    mcpServerName: "ccd_session",
  });
  expect(indirect("ccd_session", "start_session", JSON.stringify(titled.input))).toEqual({
    ...titled,
    title: "ccd_session/start_session",
  });
  const input = { items: [] };
  const card = indirect("ccd_turn", "update_plan", input);
  expect(card).toMatchObject({ name: "mcp__ccd_turn__update_plan", input });
  expect(indirect("ccd_turn", "update_plan", JSON.stringify(input))).toEqual(card);
});

test("a call through call_mcp_tool is drawn as Desktop's own mcp__<server>__<tool> card, a spaced server name included", () => {
  expect(
    toolCardOf({
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "Claude Browser"],
        ["ToolName", "tabs_close"],
        ["Arguments", wireObject([["tabId", "tab-1"]])],
      ]),
    }),
  ).toMatchObject({
    name: "mcp__Claude_Browser__tabs_close",
    input: { tabId: "tab-1" },
    title: "Claude Browser/tabs_close",
  });
});
