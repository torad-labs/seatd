import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { withDesktopToolSchemas } from "./acp-desktop-tools.policy.ts";
import { arrayField, isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import { mcpToolReferenceForInstructions } from "./acp-mcp-reference.policy.ts";
import { compactMcpToolsListResult } from "./acp-mcp-schema.policy.ts";
import { BUILT_IN_SHARE, isEagerTool, parseMcpShare, shareOfServer } from "./acp-mcp-share.policy.ts";

/*
 * The MCP share is data: the built-in `agy-mcp-share.json`, and a file laid over it field by field. These protect
 * what a session's tool budget is spent on.
 */

const FILE_TOOL_BYTES = 500;
const TERMINAL_TOOL_BYTES = 700;
const BUDGET_SAFE_MAX_BYTES = 500;
const START_SESSION_TOOL_BYTES = 480;
const STRING_BACKGROUND = /string: [^;]*\bbackground\?/u;
const BOOLEAN_WORKTREE = /boolean: [^;]*\buse_worktree\?/u;
const BOOLEAN_WAKE = /boolean: [^;]*\bwake_when_done\?/u;
const SET_SESSION_MODEL_TOOL_BYTES = 340;
const LARGE_SERVER_TOOLS = 15;
const SMALL_SERVER_TOOLS = 8;
const MIN_COORD_ITEMS = 2;
const MAX_DURATION_SECS = 10;

test("the built-in share declares every turn tool and the sibling-session tools sessions call most", () => {
  const turn = shareOfServer(BUILT_IN_SHARE, "ccd_turn");
  expect(isEagerTool(turn, "update_plan")).toBe(true);
  expect(isEagerTool(turn, "wrap_up")).toBe(true);
  const session = shareOfServer(BUILT_IN_SHARE, "ccd_session");
  for (const tool of [
    "start_session",
    "mark_chapter",
    "list_start_targets",
    "dismiss_task",
    "hand_off_to_session",
  ]) {
    expect(isEagerTool(session, tool)).toBe(true);
  }
  const management = shareOfServer(BUILT_IN_SHARE, "ccd_session_mgmt");
  expect(isEagerTool(management, "get_session")).toBe(true);
  expect(isEagerTool(management, "delete_session")).toBe(false);
  expect(isEagerTool(shareOfServer(BUILT_IN_SHARE, "terminal"), "read_terminal")).toBe(false);
  expect(session.guide).toContain("start_session");
  const peers = shareOfServer(BUILT_IN_SHARE, "splice-peers");
  expect(isEagerTool(peers, "list_peers")).toBe(true);
  expect(isEagerTool(peers, "send_peer_message")).toBe(true);
  expect(isEagerTool(peers, "peer_status")).toBe(true);
  expect(peers.guide).toContain("send_peer_message");
});

test("matches Desktop server names with spaces against catalog-normalized share keys", () => {
  const browser = shareOfServer(BUILT_IN_SHARE, "Claude Browser");
  expect(isEagerTool(browser, "computer")).toBe(true);
  expect(isEagerTool(browser, "browser_batch")).toBe(true);
  expect(isEagerTool(browser, "resize_window")).toBe(true);
  expect(isEagerTool(browser, "tabs_close")).toBe(false);
  expect(browser.toolBytes).toBeLessThanOrEqual(BUDGET_SAFE_MAX_BYTES);
  expect(shareOfServer(BUILT_IN_SHARE, "ccd_session").toolBytes).toBeLessThanOrEqual(BUDGET_SAFE_MAX_BYTES);
  const commander = shareOfServer(BUILT_IN_SHARE, "Desktop Commander");
  expect(commander.eager).toEqual([]);
  expect(isEagerTool(commander, "read_file")).toBe(false);
  const oversized = shareOfServer(BUILT_IN_SHARE, "large-custom-server", LARGE_SERVER_TOOLS);
  expect(oversized.eager).toEqual([]);
  expect(isEagerTool(oversized, "screen_tab_open")).toBe(false);
  expect(shareOfServer(BUILT_IN_SHARE, "small-custom-server", SMALL_SERVER_TOOLS).eager).toBe("*");
});

function computerSample(): JsonRecord {
  return {
    name: "computer",
    description: "Mouse and keyboard automation in the Browser pane.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: wireObject([
        ["tabId", { type: "string" }],
        ["action", { type: "string", enum: ["left_click", "type", "screenshot", "scroll", "key"] }],
        [
          "coordinate",
          {
            type: "array",
            items: { type: "number" },
            minItems: MIN_COORD_ITEMS,
            maxItems: MIN_COORD_ITEMS,
          },
        ],
        ["text", { type: "string" }],
        ["duration", { type: "number", minimum: 0, maximum: MAX_DURATION_SECS }],
        ["scroll_direction", { type: "string", enum: ["up", "down", "left", "right"] }],
        ["scroll_amount", { type: "number", minimum: 1, maximum: MAX_DURATION_SECS }],
        ["ref", { type: "string" }],
      ]),
    },
  };
}

function startSessionSample(): JsonRecord {
  return {
    name: "start_session",
    description: "Start a separate Claude Code session for a task while you stay with the user.",
    inputSchema: {
      type: "object",
      properties: wireObject([
        ["initiation", { type: "string", enum: ["user_asked", "own_initiative", "offer"] }],
        ["proposal_id", { type: "string" }],
        ["title", { type: "string" }],
        ["prompt", { type: "string" }],
        ["context", { type: "string", enum: ["fresh", "fork"] }],
        ["background", { type: "string" }],
        ["wake_when_done", { type: "boolean" }],
        ["name", { type: "string" }],
        ["use_worktree", { type: "boolean" }],
        ["model", { type: "string" }],
        ["target", { type: "string", enum: ["local", "cloud", "ssh"] }],
        ["host", { type: "string" }],
        ["cwd", { type: "string" }],
        ["environment", { type: "string" }],
        ["repository", { type: "string" }],
        ["source_branch", { type: "string" }],
        ["branch_name", { type: "string" }],
        ["preset", { type: "string" }],
        ["effort", { type: "string", enum: ["low", "medium", "high", "xhigh", "max"] }],
        [
          "permission_mode",
          { type: "string", enum: ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] },
        ],
      ]),
    },
  };
}

function coreTypedToolSamples(): readonly [string, JsonRecord][] {
  return [
    [
      "ccd_turn",
      {
        name: "wrap_up",
        description: "Fill the next-step box at the end of your turn.",
        inputSchema: {
          type: "object",
          required: ["recap"],
          properties: {
            ask: { type: "string" },
            blocked: { type: "boolean" },
            actions: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  action: { type: "string", enum: ["commit", "create_pr", "merge", "verify", "archive"] },
                  label: { type: "string" },
                },
              },
            },
            recap: { type: "string" },
          },
        },
      },
    ],
    [
      "ccd_view",
      {
        name: "show_pane",
        description: "Show a side pane beside the conversation.",
        inputSchema: {
          type: "object",
          required: ["pane"],
          properties: {
            pane: { type: "string", enum: ["diff", "file", "terminal", "tasks", "plan", "preview"] },
            path: { type: "string" },
            line: { type: "number" },
          },
        },
      },
    ],
  ];
}

test("built-in server shares keep compact tools typed and hold wide start_session/computer tools under agy's eviction cap", () => {
  for (const [serverName, rawTool] of coreTypedToolSamples()) {
    const server = shareOfServer(BUILT_IN_SHARE, serverName);
    const compacted = compactMcpToolsListResult({ tools: [rawTool] }, { server, dispatcher: undefined });
    const [tool] = arrayField(compacted, "tools").filter(isJsonRecord);
    expect(JSON.stringify(tool).length).toBeLessThanOrEqual(server.toolBytes);
    expect(recordField(recordField(tool, "inputSchema"), "properties")).toBeDefined();
  }
  const server = shareOfServer(BUILT_IN_SHARE, "Claude Browser");
  const compacted = compactMcpToolsListResult(
    { tools: [computerSample()] },
    { server, dispatcher: undefined },
  );
  const [tool] = arrayField(compacted, "tools").filter(isJsonRecord);
  expect(JSON.stringify(tool).length).toBeLessThanOrEqual(BUDGET_SAFE_MAX_BYTES);
  expect(recordField(tool, "inputSchema")).toEqual({ type: "object" });
  expect(tool?.description).toContain("Args: {");
});

test("Desktop's wide start_session declaration distinguishes background text from boolean flags within budget", () => {
  const raw = { tools: [startSessionSample()] };
  const normalized = withDesktopToolSchemas("ccd_session", raw) ?? raw;
  const server = shareOfServer(BUILT_IN_SHARE, "ccd_session");
  const compacted = compactMcpToolsListResult(normalized, { server, dispatcher: undefined });
  const [tool] = arrayField(compacted, "tools").filter(isJsonRecord);

  expect(tool?.description).toMatch(STRING_BACKGROUND);
  expect(tool?.description).toMatch(BOOLEAN_WORKTREE);
  expect(tool?.description).toMatch(BOOLEAN_WAKE);
  expect(new TextEncoder().encode(JSON.stringify(tool)).length).toBeLessThanOrEqual(START_SESSION_TOOL_BYTES);
});

function setSessionModelSample(): JsonRecord {
  return {
    name: "set_session_model",
    inputSchema: {
      type: "object",
      properties: wireObject([
        ["session_id", { type: "string" }],
        ["model", { type: "string" }],
      ]),
      required: ["session_id", "model"],
    },
  };
}

test.each([
  ["ccd_session", startSessionSample(), "Start a separate Claude Code session", START_SESSION_TOOL_BYTES],
  [
    "ccd_session_mgmt",
    setSessionModelSample(),
    "Change the model of a Desktop session",
    SET_SESSION_MODEL_TOOL_BYTES,
  ],
] as const)(
  "%s keeps its model tool’s purpose beside the catalog pointer within budget",
  (serverName, sample, purpose, cap) => {
    const server = shareOfServer(BUILT_IN_SHARE, serverName);
    const details =
      " Keep the session open and wait for Desktop to report the new configuration before assuming that the requested model took effect.";
    const raw: JsonRecord = { tools: [{ ...sample, description: `${purpose}.${details}${details}` }] };
    const normalized = withDesktopToolSchemas(serverName, raw) ?? raw;
    const compact = compactMcpToolsListResult(normalized, { server, dispatcher: undefined });
    const [tool] = arrayField(compact, "tools").filter(isJsonRecord);
    const wire = JSON.stringify(tool);
    expect(wire).toContain("Model IDs: instructions.md");
    expect(wire).toContain(purpose);
    expect(wire).toContain("model");
    expect(new TextEncoder().encode(wire).length).toBeLessThanOrEqual(cap);
    expect(mcpToolReferenceForInstructions(normalized)).toContain(purpose);
  },
);

test("a server the share does not name is handed whole, at the share's tool size", () => {
  const server = shareOfServer(BUILT_IN_SHARE, "someone-elses-server");
  expect(server).toEqual({ eager: "*", isOff: false, toolBytes: BUILT_IN_SHARE.toolBytes, guide: undefined });
});

test("a share file overrides field by field and keeps what it leaves out", () => {
  const { share, warnings } = parseMcpShare(`{
    "toolBytes": ${FILE_TOOL_BYTES},
    "servers": {
      "ccd_session_mgmt": { "eager": ["get_session"] },
      "ast-grep": { "off": true },
      "terminal": { "eager": "*", "toolBytes": ${TERMINAL_TOOL_BYTES} },
      "large-guided": { "guide": "Custom guide only." }
    }
  }`);
  expect(warnings).toEqual([]);
  const management = shareOfServer(share, "ccd_session_mgmt");
  expect(management.eager).toEqual(["get_session"]);
  expect(management.guide).toBe(shareOfServer(BUILT_IN_SHARE, "ccd_session_mgmt").guide);
  expect(management.toolBytes).toBe(FILE_TOOL_BYTES);
  expect(shareOfServer(share, "ast-grep").isOff).toBe(true);
  expect(shareOfServer(share, "terminal", LARGE_SERVER_TOOLS)).toMatchObject({
    eager: "*",
    toolBytes: TERMINAL_TOOL_BYTES,
  });
  expect(shareOfServer(share, "large-guided", LARGE_SERVER_TOOLS).eager).toEqual([]);
  expect(shareOfServer(share, "ccd_turn").eager).toBe("*");
});

test("unknown keys and unusable values are reported and change nothing", () => {
  const { share, warnings } = parseMcpShare(
    '{"budget": 1, "toolBytes": 10, "servers": {"ccd_turn": {"eager": 3, "priority": 1}, "ccd_view": []}}',
  );

  expect(warnings).toEqual([
    "unknown key budget is ignored",
    "unknown key servers.ccd_turn.priority is ignored",
    'servers.ccd_turn.eager must be "*" or a list of tool names',
    "servers.ccd_view must be an object",
    "toolBytes 10 is under 120 and is ignored",
  ]);
  expect(share.toolBytes).toBe(BUILT_IN_SHARE.toolBytes);
  expect(shareOfServer(share, "ccd_turn").eager).toBe("*");
});

test("a share file that is not a JSON object leaves the built-in share", () => {
  expect(parseMcpShare("{ not json").share).toBe(BUILT_IN_SHARE);
  expect(parseMcpShare("[]").warnings).toEqual([
    "the MCP share file is not an object; the built-in share is used",
  ]);
  expect(parseMcpShare(undefined)).toEqual({ share: BUILT_IN_SHARE, warnings: [] });
});
