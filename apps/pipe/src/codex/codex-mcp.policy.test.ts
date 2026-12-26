import { expect, test } from "bun:test";
import type { AcpMcpServer } from "../acp/acp.types.ts";
import { codexMcpLaunchOf } from "./codex-mcp.policy.ts";

const DESKTOP_LIMIT = /^mcp_servers\.ccd_session\.tool_timeout_sec=\d+$/u;
const A_WEEK_S = 604_800;

const BRIDGED: AcpMcpServer = {
  name: "ccd",
  type: "http",
  url: "http://127.0.0.1:42000/mcp/ccd",
  headers: [{ name: "authorization", value: "Bearer tok-val" }],
};

/** A name the wrapper exports from a slot, as it reads inside the JSON-quoted script. */
const EXPORTED_NAME = /(?<name>\w+)=\\"\$CODEX_MCP_ENV_/gu;

const STDIO: AcpMcpServer = {
  name: "local",
  command: "/usr/bin/tool",
  args: [],
  env: [{ name: "API_KEY", value: "key-val" }],
};

test("Codex adds a shell policy only to blank each secret slot, without replacing user exclusions", () => {
  const plain: AcpMcpServer = { name: "plain", command: "/usr/bin/env", args: [], env: [] };
  expect(codexMcpLaunchOf([plain]).args).toEqual(["-c", 'mcp_servers.plain.command="/usr/bin/env"']);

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
function stdioServerOf(names: readonly string[]): AcpMcpServer {
  return {
    name: "local",
    command: "/usr/bin/tool",
    args: [],
    env: names.map((name) => ({ name, value: "x" })),
  };
}

/** The variable names a launch's stdio wrapper exports to its server, in order. */
function passedTo(server: AcpMcpServer, env: Readonly<Record<string, string>>): string[] {
  const wrapper = codexMcpLaunchOf([server], env).args.find((arg) => arg.includes(".args=")) ?? "";
  return [...wrapper.matchAll(EXPORTED_NAME)].map((match) => match.groups?.name ?? "");
}

test("a stdio server's variables never pass the default loader patterns, nor what the configured denylist adds", () => {
  const server = stdioServerOf([
    "LD_PRELOAD",
    "NODE_OPTIONS",
    "CUSTOM_SECRET",
    "SEATD_ROOT",
    "TORAD_RUN",
    "API_KEY",
  ]);

  expect(passedTo(server, {})).toEqual(["NODE_OPTIONS", "CUSTOM_SECRET", "API_KEY"]);
  // An operator's own list adds to the loader patterns here: it never lets LD_PRELOAD through.
  expect(passedTo(server, Object.fromEntries([["SEATD_ENV_DENYLIST", '["CUSTOM_*"]']]))).toEqual([
    "NODE_OPTIONS",
    "API_KEY",
  ]);
  expect(passedTo(server, Object.fromEntries([["SEATD_ENV_DENYLIST", "[]"]]))).toEqual([
    "NODE_OPTIONS",
    "CUSTOM_SECRET",
    "API_KEY",
  ]);
  expect(passedTo(server, Object.fromEntries([["SEATD_ENV_DENYLIST", "not json"]]))).toEqual([
    "NODE_OPTIONS",
    "CUSTOM_SECRET",
    "API_KEY",
  ]);
});

test("under SEATD_EXEC_POLICY=profiles a stdio server keeps the interpreter variables its configuration gives it", () => {
  const interpreters = ["NODE_OPTIONS", "BUN_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "RUBYOPT", "PERL5OPT"];
  const server = stdioServerOf(["LD_PRELOAD", ...interpreters]);

  expect(passedTo(server, Object.fromEntries([["SEATD_EXEC_POLICY", "profiles"]]))).toEqual(interpreters);
});

test("only Desktop's own servers get longer than Codex's own limit to answer a call, which can wait for the person", () => {
  const { args } = codexMcpLaunchOf(
    [
      { type: "http", name: "ccd_session", url: "http://127.0.0.1:1/mcp/ccd_session", headers: [] },
      { type: "http", name: "docs", url: "https://docs.test/mcp", headers: [] },
    ],
    {},
    ["ccd_session"],
  );
  const limits = args.filter((arg) => arg.includes("tool_timeout_sec"));
  expect(limits).toEqual([expect.stringMatching(DESKTOP_LIMIT)]);
  expect(Number(limits[0]?.split("=")[1])).toBeGreaterThan(A_WEEK_S);
});
