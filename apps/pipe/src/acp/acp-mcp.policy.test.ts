import { expect, test } from "bun:test";
import type { JsonValue } from "./acp.types.ts";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import {
  agyMcpServersOf,
  parseDesktopMcpServers,
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";

test("converts stdio env and http headers to name-value pairs and bridges sdk servers", () => {
  const parsed = parseDesktopMcpServers(
    wireObject([
      [
        "localTools",
        {
          type: "stdio",
          command: "/usr/local/bin/mcp-tool",
          args: ["--flag"],
          env: wireObject([["API_KEY", "redacted-test-value"]]),
        },
      ],
      [
        "remoteApi",
        {
          type: "http",
          url: "https://mcp.example.test/v1",
          headers: { "X-Custom": "abc" },
        },
      ],
      ["ccd_session", { type: "sdk", name: "ccd_session" }],
      ["ccd_view", { type: "sdk", name: "ccd_view" }],
    ]),
  );
  expect(parsed.sdkNames).toEqual(["ccd_session", "ccd_view"]);
  expect(parsed.allNames).toEqual(["localTools", "remoteApi", "ccd_session", "ccd_view"]);

  const agyServers = agyMcpServersOf(parsed, {
    urlPrefix: "http://127.0.0.1:43210/mcp",
    token: "bridge-secret",
  });
  expect(agyServers).toEqual([
    {
      name: "localTools",
      command: "/usr/local/bin/mcp-tool",
      args: ["--flag"],
      env: [{ name: "API_KEY", value: "redacted-test-value" }],
    },
    {
      name: "remoteApi",
      type: "http",
      url: "https://mcp.example.test/v1",
      headers: [{ name: "X-Custom", value: "abc" }],
    },
    {
      name: "ccd_session",
      type: "http",
      url: "http://127.0.0.1:43210/mcp/ccd_session",
      headers: [{ name: "Authorization", value: "Bearer bridge-secret" }],
    },
    {
      name: "ccd_view",
      type: "http",
      url: "http://127.0.0.1:43210/mcp/ccd_view",
      headers: [{ name: "Authorization", value: "Bearer bridge-secret" }],
    },
  ]);
});

test("reads Desktop 6.28899.2 top-level sdkMcpServers array and sdkMcpServerManifests", () => {
  const parsed = parseInitializeMcpRequest({
    subtype: "initialize",
    sdkMcpServers: ["ccd_session", "ccd_view", "computer-use"],
    sdkMcpServerManifests: wireObject([
      [
        "ccd_session",
        {
          initializeResult: { protocolVersion: "2025-11-25" },
          toolsListResult: { tools: [{ name: "start_session" }] },
        },
      ],
    ]),
    mcpServers: {
      localStdio: { type: "stdio", command: "/bin/mcp", args: [] },
    },
  });
  expect(parsed.sdkNames).toEqual(["ccd_session", "ccd_view", "computer-use"]);
  expect(parsed.allNames).toEqual(["localStdio", "ccd_session", "ccd_view", "computer-use"]);
  expect(parsed.manifests.get("ccd_session")).toEqual({
    initializeResult: { protocolVersion: "2025-11-25" },
    toolsListResult: { tools: [{ name: "start_session" }] },
  });
});

test("merges inline --mcp-config servers such as splice-peers unless already in ownMcpServers", () => {
  const inline = JSON.stringify({
    mcpServers: {
      "splice-peers": { type: "stdio", command: "/usr/local/bin/splice", args: ["peer", "mcp"] },
    },
  });
  const launch = parseClaudeArgs([`--mcp-config=${inline}`]);
  const emptyInit = parseInitializeMcpRequest({ subtype: "initialize" });

  const merged = withLaunchMcpConfigs(emptyInit, launch.mcpConfigs, []);
  expect(merged.external).toEqual([
    { name: "splice-peers", command: "/usr/local/bin/splice", args: ["peer", "mcp"], env: [] },
  ]);

  const dedupedAgainstOwn = withLaunchMcpConfigs(emptyInit, launch.mcpConfigs, [
    { name: "splice-peers", transport: "stdio", isDisabled: false },
  ]);
  expect(dedupedAgainstOwn.external).toEqual([]);
  expect(
    sessionCardServerNamesOf(emptyInit, [
      { name: "splice-peers", transport: "stdio", isDisabled: false },
      { name: "disabled-srv", transport: "stdio", isDisabled: true },
    ]),
  ).toEqual(["splice-peers"]);

  const variadic = parseClaudeArgs(["--mcp-config", inline, '{"mcpServers":{}}', "--verbose"]);
  expect(variadic.mcpConfigs).toEqual([inline, '{"mcpServers":{}}']);
});

test("a server whose arguments, environment or headers are null is one that gives none", () => {
  const parsed = parseInitializeMcpRequest({
    subtype: "mcp_set_servers",
    servers: {
      local: { command: "/bin/mcp", args: null, env: null },
      remote: { type: "http", url: "https://mcp.example.test", headers: null },
    },
  });
  expect(parsed.errors).toEqual({});
  expect(parsed.external).toEqual([
    { name: "local", command: "/bin/mcp", args: [], env: [] },
    { name: "remote", type: "http", url: "https://mcp.example.test", headers: [] },
  ]);
});

const TOKEN = "test-token-never-said";

test.each<readonly [name: string, entry: JsonValue, reason: string]>([
  ["no object", TOKEN, "it must be an object"],
  ["null", null, "it must be an object"],
  ["unknown type", { type: TOKEN, url: TOKEN }, '"type" must be "stdio", "http", "sse" or "sdk"'],
  ["no url", { type: "http", headers: { a: TOKEN } }, '"url" must be a non-empty string for type "http"'],
  ["empty url", { type: "sse", url: "" }, '"url" must be a non-empty string for type "sse"'],
  ["no command", { env: { a: TOKEN } }, '"command" must be a non-empty string for type "stdio"'],
  [
    "odd command",
    { type: "stdio", command: [TOKEN] },
    '"command" must be a non-empty string for type "stdio"',
  ],
  ["", { type: "stdio", command: "/bin/mcp" }, "the server has no name"],
  ["odd args", { command: "/bin/mcp", args: [TOKEN, 1] }, '"args" must be an array of strings'],
  ["args no list", { command: "/bin/mcp", args: TOKEN }, '"args" must be an array of strings'],
  ["odd env", { command: "/bin/mcp", env: { a: TOKEN, port: 8080 } }, '"env" must be an object of strings'],
  ["env a list", { command: "/bin/mcp", env: [TOKEN] }, '"env" must be an object of strings'],
  [
    "odd headers",
    { type: "http", url: "https://mcp.example.test", headers: { a: TOKEN, b: null } },
    '"headers" must be an object of strings',
  ],
])("an entry that is no server is left out under its name with a reason: %p", (name, entry, reason) => {
  const parsed = parseInitializeMcpRequest({
    subtype: "mcp_set_servers",
    servers: { good: { type: "stdio", command: "/bin/mcp" }, [name]: entry },
  });
  expect(parsed.allNames).toEqual(["good"]);
  expect(parsed.errors).toEqual({ [name]: `Invalid MCP server config: ${reason}` });
  expect(JSON.stringify(parsed.errors)).not.toContain(TOKEN);
});
