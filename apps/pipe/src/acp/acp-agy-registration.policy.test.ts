import { expect, test } from "bun:test";
import { agyMcpConfigOf } from "./acp-agy-registration.policy.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";

/*
 * `agy` reads the session's MCP servers from a config file, where every tool stays callable. This protects that each
 * server is written there as `agy` reads it, with the bearer the loopback asks for.
 */

test("each server is written as agy's mcp_config.json reads it: a URL with its headers, or a command", () => {
  expect(
    agyMcpConfigOf([
      {
        name: "ccd_session",
        type: "http",
        url: "http://127.0.0.1:4100/mcp/ccd_session",
        headers: [{ name: "Authorization", value: "Bearer loopback" }],
      },
      { name: "open", type: "http", url: "https://mcp.example.test/open", headers: [] },
      { name: "ast-grep", command: "ast-grep-mcp", args: ["--stdio"], env: [{ name: "LANG", value: "C" }] },
    ]),
  ).toEqual({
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
    ]),
  });
});

test("a server is registered under the name Desktop writes in its tools' names, which agy takes calls under", () => {
  const config = agyMcpConfigOf([
    { name: "Claude Browser", type: "http", url: "http://127.0.0.1:4100/mcp/browser", headers: [] },
    { name: "plugin:figma:figma", command: "figma-mcp", args: [], env: [] },
  ]);
  expect(Object.keys(recordField(config, "mcpServers") ?? {})).toEqual([
    "Claude_Browser",
    "plugin_figma_figma",
  ]);
});

test("a session with no servers leaves agy an empty list, so servers it held before are gone", () => {
  expect(agyMcpConfigOf([])).toEqual({ mcpServers: {} });
});
