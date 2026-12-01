import { expect, test } from "bun:test";
import type { SdkMcpManifest } from "./acp.types.ts";
import { agySystemPromptAppendOf } from "./acp-guidance.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import {
  acpMcpServersOf,
  offServerNamesOf,
  parseDesktopMcpServers,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";
import {
  bindExternalHttpTargets,
  externalHttpTargetAt,
  externalHttpTargetsOf,
} from "./acp-mcp-external.policy.ts";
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

test("an explicitly bridged HTTP server keeps its name without exposing credentials on native collision", () => {
  const { share } = parseMcpShare('{"servers":{"exa":{"bridgeHttp":true},"ast-grep":{"bridgeHttp":true}}}');
  const targets = externalHttpTargetsOf(PARSED, share, []);
  const bound = bindExternalHttpTargets(targets, undefined, () => "exa-1");
  const routed = acpMcpServersOf(PARSED, BRIDGE, share, bound);
  expect(routed).toContainEqual({
    name: "exa",
    type: "http",
    url: `${BRIDGE.urlPrefix}/exa?external-route=exa-1`,
    headers: [{ name: "Authorization", value: "Bearer t" }],
  });
  expect([...targets.keys()]).toEqual(["exa"]);
  const colliding = externalHttpTargetsOf(PARSED, share, [
    { name: "exa", transport: "http", isDisabled: true },
  ]);
  expect([...colliding.keys()]).toEqual([]);
  expect(acpMcpServersOf(PARSED, BRIDGE, share).map(({ name }) => name)).not.toContain("exa");
  const launch =
    '{"mcpServers":{"exa":{"type":"http","url":"https://mcp.example.test/exa","headers":{"authorization":"Bearer synthetic"}}}}';
  const empty = parseDesktopMcpServers(undefined);
  expect(
    withLaunchMcpConfigs(empty, [launch], [{ name: "exa", transport: "http", isDisabled: true }]),
  ).toEqual(empty);
});

test("different destinations under one MCP name get different routes while an unchanged route is reusable", () => {
  const { share } = parseMcpShare('{"servers":{"exa":{"bridgeHttp":true}}}');
  const targets = externalHttpTargetsOf(PARSED, share, []);
  const first = bindExternalHttpTargets(targets, undefined, () => "route-a");
  const same = bindExternalHttpTargets(targets, first, () => "unused");
  expect(externalHttpTargetAt(same, "exa", "route-a")?.url).toBe("https://mcp.example.test/exa");
  const next = bindExternalHttpTargets(
    new Map([["exa", { name: "exa", type: "http", url: "https://other.example.test/mcp", headers: [] }]]),
    first,
    () => "route-b",
  );
  expect(externalHttpTargetAt(next, "exa", "route-a")).toBeUndefined();
  expect(externalHttpTargetAt(next, "exa", "route-b")?.url).toBe("https://other.example.test/mcp");
  expect(externalHttpTargetAt(first, "exa", "route-b")).toBeUndefined();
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
