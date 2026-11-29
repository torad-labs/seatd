import { expect, test } from "bun:test";
import type { AcpMcpServer } from "../acp/acp.types.ts";
import { codexMcpLaunchOf } from "./codex-mcp.policy.ts";

const BRIDGED: AcpMcpServer = {
  name: "ccd",
  type: "http",
  url: "http://127.0.0.1:42000/mcp/ccd",
  headers: [{ name: "authorization", value: "Bearer tok-val" }],
};

const STDIO: AcpMcpServer = {
  name: "local",
  command: "/usr/bin/tool",
  args: [],
  env: [{ name: "API_KEY", value: "key-val" }],
};

test("every secret slot is given an empty value in the commands Codex runs", () => {
  const launch = codexMcpLaunchOf([BRIDGED, STDIO]);
  expect(Object.entries(launch.env)).toEqual([
    ["CODEX_MCP_HDR_0", "Bearer tok-val"],
    ["CODEX_MCP_ENV_0", "key-val"],
  ]);
  expect(launch.args.filter((arg) => arg.startsWith("shell_environment_policy."))).toEqual([
    'shell_environment_policy.set.CODEX_MCP_HDR_0=""',
    'shell_environment_policy.set.CODEX_MCP_ENV_0=""',
  ]);
});

test("the user's own shell policy is never replaced: no exclude list is passed", () => {
  const launch = codexMcpLaunchOf([BRIDGED, STDIO]);
  expect(launch.args.some((arg) => arg.startsWith("shell_environment_policy.exclude"))).toBe(false);
});

test("a launch with no secret slot passes no shell policy at all", () => {
  const plain: AcpMcpServer = { name: "plain", command: "/usr/bin/env", args: [], env: [] };
  expect(codexMcpLaunchOf([plain]).args).toEqual(["-c", 'mcp_servers.plain.command="/usr/bin/env"']);
});
