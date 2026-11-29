import type { AcpMcpServer } from "../acp/acp.types.ts";

const SAFE_SERVER_NAME = /^[A-Za-z0-9_-]+$/u;
const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const STRIPPED_STDIO_PREFIXES: readonly string[] = [
  "LD_",
  "DYLD_",
  "BASH_FUNC_",
  "SEATD_",
  "TORAD_",
  "CODEX_MCP_",
];
/** Matches every synthetic slot below; Codex compares exclude patterns as case-insensitive globs. */
const SLOT_EXCLUDE = "CODEX_MCP_*";

function tomlKey(key: string): string {
  if (SAFE_SERVER_NAME.test(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function tomlTable(pairs: readonly { readonly name: string; readonly value: string }[]): string {
  return `{${pairs.map((pair) => `${tomlKey(pair.name)}=${JSON.stringify(pair.value)}`).join(",")}}`;
}

function isStrippedStdioEnv(name: string): boolean {
  if (!SAFE_ENV_NAME.test(name)) {
    return true;
  }
  return STRIPPED_STDIO_PREFIXES.some((prefix) => name.startsWith(prefix));
}

interface CodexMcpLaunch {
  readonly args: string[];
  readonly env: Record<string, string>;
}

interface McpEncodeState {
  readonly args: string[];
  readonly envEntries: [string, string][];
  headerSlot: number;
  stdioEnvSlot: number;
}

function encodeHttpMcpServer(
  base: string,
  server: Extract<AcpMcpServer, { readonly url: string }>,
  state: McpEncodeState,
): void {
  state.args.push("-c", `${base}.url=${JSON.stringify(server.url)}`);
  if (server.headers.length === 0) {
    return;
  }
  const refs: { readonly name: string; readonly value: string }[] = [];
  for (const pair of server.headers) {
    const envVar = `CODEX_MCP_HDR_${state.headerSlot}`;
    state.headerSlot += 1;
    state.envEntries.push([envVar, pair.value]);
    refs.push({ name: pair.name, value: envVar });
  }
  state.args.push("-c", `${base}.env_http_headers=${tomlTable(refs)}`);
}

function encodeStdioMcpServer(
  base: string,
  server: Extract<AcpMcpServer, { readonly command: string }>,
  state: McpEncodeState,
): void {
  const kept = server.env.filter((pair) => !isStrippedStdioEnv(pair.name));
  if (kept.length === 0) {
    state.args.push("-c", `${base}.command=${JSON.stringify(server.command)}`);
    if (server.args.length > 0) {
      state.args.push("-c", `${base}.args=[${server.args.map((arg) => JSON.stringify(arg)).join(",")}]`);
    }
    return;
  }
  const exports: string[] = [];
  const slots: string[] = [];
  for (const pair of kept) {
    const slot = `CODEX_MCP_ENV_${state.stdioEnvSlot}`;
    state.stdioEnvSlot += 1;
    state.envEntries.push([slot, pair.value]);
    slots.push(slot);
    exports.push(`${pair.name}="$${slot}"`);
  }
  const script = `export ${exports.join(" ")}; unset ${slots.join(" ")}; exec "$0" "$@"`;
  const wrapperArgs = ["-c", script, server.command, ...server.args];
  state.args.push("-c", `${base}.command="/bin/sh"`);
  state.args.push("-c", `${base}.args=[${wrapperArgs.map((arg) => JSON.stringify(arg)).join(",")}]`);
  state.args.push("-c", `${base}.env_vars=[${slots.map((slot) => JSON.stringify(slot)).join(",")}]`);
}

/**
 * Encodes normalized MCP servers into `-c mcp_servers.<name>...` CLI args and child environment variables
 * for `codex app-server`. Connector secrets and settings live in synthetic `CODEX_MCP_ENV_<n>` / `CODEX_MCP_HDR_<n>`
 * slots (`0400` in `/proc/<pid>/environ`, never on `argv` and never overriding `codex app-server`'s own environment),
 * and loader/seatd authority variables (`LD_*`, `DYLD_*`, `SEATD_*`) are stripped.
 *
 * Codex hands its own environment to every command the model runs unless a name is excluded, so the slots are
 * excluded by `shell_environment_policy.exclude`. That override replaces the user's list, so `shellExcludes` (the
 * user's own patterns) is carried into it.
 */
function codexMcpLaunchOf(
  servers: readonly AcpMcpServer[],
  shellExcludes: readonly string[] = [],
): CodexMcpLaunch {
  const state: McpEncodeState = {
    args: [],
    envEntries: [],
    headerSlot: 0,
    stdioEnvSlot: 0,
  };
  for (const server of servers) {
    const base = `mcp_servers.${tomlKey(server.name)}`;
    if ("url" in server) {
      encodeHttpMcpServer(base, server, state);
    } else {
      encodeStdioMcpServer(base, server, state);
    }
  }
  if (state.envEntries.length > 0) {
    const excludes = [...new Set([...shellExcludes, SLOT_EXCLUDE])];
    state.args.push(
      "-c",
      `shell_environment_policy.exclude=[${excludes.map((name) => JSON.stringify(name)).join(",")}]`,
    );
  }
  return { args: state.args, env: Object.fromEntries(state.envEntries) };
}

export type { CodexMcpLaunch };
export { codexMcpLaunchOf };
