import { expect, test } from "bun:test";
import { agyMcpConfigOf } from "./acp-agy-registration.policy.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * `agy` reads the session's MCP servers from a config file, where every tool stays callable. This protects that each
 * server is written there as `agy` reads it, with the bearer the loopback asks for.
 */

test("the config preserves HTTP headers and commands under Desktop's callable server names", () => {
  const config = agyMcpConfigOf([
    {
      name: "ccd_session",
      type: "http",
      url: "http://127.0.0.1:4100/mcp/ccd_session",
      headers: [{ name: "Authorization", value: "Bearer loopback" }],
    },
    { name: "open", type: "http", url: "https://mcp.example.test/open", headers: [] },
    { name: "ast-grep", command: "ast-grep-mcp", args: ["--stdio"], env: [{ name: "LANG", value: "C" }] },
    { name: "Claude Browser", type: "http", url: "http://127.0.0.1:4100/mcp/browser", headers: [] },
    { name: "plugin:figma:figma", command: "figma-mcp", args: [], env: [] },
  ]);
  expect(config).toEqual({
    mcpServers: wireObject([
      [
        "ccd_session",
        {
          url: "http://127.0.0.1:4100/mcp/ccd_session",
          headers: wireObject([["Authorization", "Bearer loopback"]]),
        },
      ],
      ["open", { url: "https://mcp.example.test/open" }],
      ["ast-grep", { command: "ast-grep-mcp", args: ["--stdio"], env: wireObject([["LANG", "C"]]) }],
      ["Claude_Browser", { url: "http://127.0.0.1:4100/mcp/browser" }],
      ["plugin_figma_figma", { command: "figma-mcp", args: [], env: {} }],
    ]),
  });
  expect(Object.keys(recordField(config, "mcpServers") ?? {})).toEqual([
    "ccd_session",
    "open",
    "ast-grep",
    "Claude_Browser",
    "plugin_figma_figma",
  ]);
});
