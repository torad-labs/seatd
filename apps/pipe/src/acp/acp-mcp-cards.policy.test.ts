import { expect, test } from "bun:test";
import { wireObject } from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

/*
 * `agy` calls a declared MCP tool directly as `mcp_<server>_<tool>`, most often a Desktop one; Desktop only knows it as
 * `mcp__<server>__<tool>`. Until the session's server names were used, such a call was drawn under `agy`'s own name.
 */

const SERVERS = ["ccd_session", "ccd_session_mgmt", "exa"];

test("a direct call of a declared MCP tool is drawn as that server's tool, without agy's summary", () => {
  const card = toolCardOf(
    {
      toolCallId: "call-1",
      name: "mcp_ccd_session_mgmt_get_session",
      title: "Run mcp_ccd_session_mgmt_get_session",
      kind: "other",
      rawInput: wireObject([
        ["session_id", "self"],
        ["toolSummary", "Inspect this session"],
      ]),
    },
    SERVERS,
  );
  expect(card).toEqual({
    name: "mcp__ccd_session_mgmt__get_session",
    input: wireObject([["session_id", "self"]]),
    title: "Inspect this session",
    trackedTask: undefined,
  });
  expect(toolCardOf({ name: "mcp_ccd_session_start_session", rawInput: {} }, SERVERS).name).toBe(
    "mcp__ccd_session__start_session",
  );
});

test("a name that matches no server of the session is left as agy named it", () => {
  expect(toolCardOf({ name: "mcp_unknown_tool", rawInput: { a: 1 } }, SERVERS).name).toBe("mcp_unknown_tool");
  expect(toolCardOf({ name: "mcp_ccd_session_mgmt_get_session", rawInput: {} }).name).toBe(
    "mcp_ccd_session_mgmt_get_session",
  );
});

test("call_mcp_tool's arguments are the card's input whether agy sent them as an object or as JSON text", () => {
  const card = toolCardOf({
    name: "call_mcp_tool",
    title: "Plan",
    rawInput: wireObject([
      ["ServerName", "ccd_turn"],
      ["ToolName", "update_plan"],
      ["Arguments", '{"items":[]}'],
    ]),
  });
  expect(card).toMatchObject({ name: "mcp__ccd_turn__update_plan", input: { items: [] } });
});

test("a server whose name holds a space or a hyphen is matched as agy writes it in a direct call's name", () => {
  const servers = ["Claude Browser", "team-memory"];
  const card = toolCardOf(
    {
      name: "mcp_Claude_Browser_navigate",
      rawInput: wireObject([
        ["url", "https://example.test/"],
        ["toolSummary", "Open the preview"],
      ]),
    },
    servers,
  );
  expect(card).toEqual({
    name: "mcp__Claude_Browser__navigate",
    input: wireObject([["url", "https://example.test/"]]),
    title: "Open the preview",
    trackedTask: undefined,
  });
  expect(toolCardOf({ name: "mcp_team-memory_recall", rawInput: {} }, servers).name).toBe(
    "mcp__team-memory__recall",
  );
});

test("an mcp_ name no server explains keeps agy's name and arguments, never read as a subagent or given a description", () => {
  const call = { name: "mcp_unlisted_render_caption", kind: "other", title: "fixture" };
  const delegationLike = wireObject([
    ["Prompt", "x"],
    ["Role", "caption"],
    ["toolSummary", "r"],
    ["extra", "k"],
  ]);
  expect(toolCardOf({ ...call, rawInput: delegationLike }, ["ccd_turn"])).toEqual({
    name: "mcp_unlisted_render_caption",
    input: delegationLike,
    title: "fixture",
    trackedTask: undefined,
  });
  expect(toolCardOf({ ...call, rawInput: {} }, ["ccd_turn"])).toEqual({
    name: "mcp_unlisted_render_caption",
    input: {},
    title: "fixture",
    trackedTask: undefined,
  });
});

test("of two servers agy writes alike, the one already named as agy writes it names the call, in either order", () => {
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

test("unwraps call_tool dispatcher envelopes into Desktop's own mcp__<server>__<tool> card", () => {
  expect(
    toolCardOf(
      {
        name: "mcp_ccd_session_call_tool",
        rawInput: wireObject([
          ["tool", "start_session"],
          ["arguments", wireObject([["title", "Worker"]])],
          ["toolSummary", "Start sibling session"],
        ]),
      },
      SERVERS,
    ),
  ).toEqual({
    name: "mcp__ccd_session__start_session",
    input: wireObject([["title", "Worker"]]),
    title: "Start sibling session",
    trackedTask: undefined,
  });
  expect(
    toolCardOf({
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "ccd_session"],
        ["ToolName", "call_tool"],
        [
          "Arguments",
          wireObject([
            ["tool", "start_session"],
            ["arguments", '{"title":"Worker"}'],
          ]),
        ],
      ]),
    }),
  ).toMatchObject({
    name: "mcp__ccd_session__start_session",
    input: { title: "Worker" },
    title: "ccd_session/start_session",
  });
});

test("normalizes space-separated ServerName on flat call_tool arguments and preserves refused broken JSON envelopes", () => {
  expect(
    toolCardOf({
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", "Claude Browser"],
        ["ToolName", "call_tool"],
        [
          "Arguments",
          wireObject([
            ["tool", "tabs_close"],
            ["tabId", "tab-1"],
          ]),
        ],
      ]),
    }),
  ).toMatchObject({
    name: "mcp__Claude_Browser__tabs_close",
    input: { tabId: "tab-1" },
    title: "Claude Browser/tabs_close",
  });
  expect(
    toolCardOf(
      {
        name: "mcp_ccd_session_call_tool",
        rawInput: wireObject([
          ["tool", "start_session"],
          ["arguments", "{broken"],
        ]),
      },
      SERVERS,
    ),
  ).toMatchObject({
    name: "mcp__ccd_session__call_tool",
    input: { tool: "start_session", arguments: "{broken" },
  });
});
