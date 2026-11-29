import { expect, test } from "bun:test";
import { parseClaudeArgs } from "./acp-args.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import {
  acpMcpServersOf,
  parseDesktopMcpServers,
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
} from "./acp-mcp.policy.ts";

test("converts stdio env and http headers to ACP name-value pairs and bridges sdk servers", () => {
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

  const acpServers = acpMcpServersOf(parsed, {
    urlPrefix: "http://127.0.0.1:43210/mcp",
    token: "bridge-secret",
  });
  expect(acpServers).toEqual([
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
