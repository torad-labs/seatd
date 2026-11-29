import { expect, test } from "bun:test";
import type { SdkMcpManifest } from "./acp.types.ts";
import { agySystemPromptAppendOf } from "./acp-guidance.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { acpMcpServersOf, offServerNamesOf, parseDesktopMcpServers } from "./acp-mcp.policy.ts";
import { BUILT_IN_SHARE, parseMcpShare } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import { appliedListOf } from "./acp-mcp-status.policy.ts";

/*
 * What a session hands `agy` once its MCP share applies: a server the share keeps off is not given to `agy`, is
 * reported to Desktop as disabled and is named in the guide, and the guide says how to reach undeclared tools.
 */

const PARSED = parseDesktopMcpServers(
  wireObject([
    ["ast-grep", { type: "stdio", command: "ast-grep-mcp", args: [], env: {} }],
    ["exa", { type: "http", url: "https://mcp.example.test/exa", headers: {} }],
    ["ccd_turn", { type: "sdk" }],
    ["Desktop_Commander", { type: "sdk" }],
  ]),
);
const SHARE: McpShare = parseMcpShare(
  '{"servers": {"ast-grep": {"off": true}, "Desktop_Commander": {"off": true}}}',
).share;
const BRIDGE = { urlPrefix: "http://127.0.0.1:1/mcp", token: "t" };

test("a server the share keeps off is not handed to agy and is reported disabled", () => {
  expect(acpMcpServersOf(PARSED, BRIDGE, SHARE).map((server) => server.name)).toEqual(["exa", "ccd_turn"]);
  expect(acpMcpServersOf(PARSED, BRIDGE).map((server) => server.name)).toEqual([
    "ast-grep",
    "exa",
    "ccd_turn",
    "Desktop_Commander",
  ]);
  expect(offServerNamesOf(PARSED, SHARE)).toEqual(["ast-grep", "Desktop_Commander"]);
  expect(appliedListOf(PARSED, SHARE)).toEqual([
    { name: "ast-grep", status: "disabled", scope: "dynamic", transport: "stdio" },
    { name: "exa", status: "connected", scope: "dynamic", transport: "http" },
    { name: "ccd_turn", status: "connected", scope: "dynamic", transport: "sdk" },
    { name: "Desktop_Commander", status: "disabled", scope: "dynamic", transport: "sdk" },
  ]);
});

test("the guide names each undeclared tool with the dispatcher that reaches it, and the servers kept off", () => {
  const manifests = new Map<string, SdkMcpManifest>([
    [
      "terminal",
      {
        initializeResult: undefined,
        toolsListResult: { tools: [{ name: "open_terminal_tab" }, { name: "read_terminal" }] },
      },
    ],
    ["ccd_turn", { initializeResult: undefined, toolsListResult: { tools: [{ name: "update_plan" }] } }],
  ]);
  const append =
    agySystemPromptAppendOf({
      sdkServerNames: ["terminal", "ccd_turn"],
      manifests,
      share: BUILT_IN_SHARE,
      offServerNames: ["ast-grep"],
    }) ?? "";
  expect(append).toContain("- `terminal`: through `call_tool`: open_terminal_tab, read_terminal");
  expect(append).toContain("- `ccd_turn`: update_plan");
  expect(append).toContain("call `mcp_<server>_call_tool` directly");
  expect(append).toContain('with `{ tool: "<tool>", arguments: { ... } }`');
  expect(append).toContain("their tools cannot be called here: `ast-grep`.");
});
