import { expect, test } from "bun:test";
import type { AcpMcpServer } from "../acp/acp.types.ts";
import { codexMcpLaunchOf } from "./codex-mcp.policy.ts";

const BRIDGED: AcpMcpServer = {
  name: "ccd",
  type: "http",
  url: "http://127.0.0.1:42000/mcp/ccd",
  headers: [{ name: "authorization", value: "Bearer tok-val" }],
};

test("keeps MCP secret slots out of the commands Codex runs", () => {
  const launch = codexMcpLaunchOf([BRIDGED]);
  expect(Object.keys(launch.env)).toEqual(["CODEX_MCP_HDR_0"]);
  expect(launch.args.slice(-2)).toEqual(["-c", 'shell_environment_policy.exclude=["CODEX_MCP_*"]']);
});

test("carries the user's own shell excludes into the override that replaces their list", () => {
  expect(codexMcpLaunchOf([BRIDGED], ["AWS_*", "CODEX_MCP_*"]).args.at(-1)).toBe(
    'shell_environment_policy.exclude=["AWS_*","CODEX_MCP_*"]',
  );
});

test("leaves the user's shell excludes alone when no secret slot is in the environment", () => {
  const plain: AcpMcpServer = { name: "plain", command: "/usr/bin/env", args: [], env: [] };
  expect(codexMcpLaunchOf([plain], ["AWS_*"]).args).toEqual([
    "-c",
    'mcp_servers.plain.command="/usr/bin/env"',
  ]);
});
