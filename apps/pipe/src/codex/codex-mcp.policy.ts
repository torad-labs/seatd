import { configuredEnvDenylistOf, isDenied, isInSeatdNamespace } from "@seatd/protocol/seatd-environment";
import { DEFAULT_ENV_DENYLIST } from "@seatd/protocol/seatd-variables";
import type { Environment } from "@seatd/protocol/variable-names";
import type { AcpMcpServer } from "../acp/acp.types.ts";

const BARE_KEY = /^[A-Za-z0-9_-]+$/u;
const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** The translator's own slots for a connector's secrets (`CODEX_MCP_ENV_<n>`, `CODEX_MCP_HDR_<n>`). */
const SLOT_PREFIX = "CODEX_MCP_";

function tomlKey(key: string): string {
  if (BARE_KEY.test(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function tomlTable(pairs: readonly { readonly name: string; readonly value: string }[]): string {
  return `{${pairs.map((pair) => `${tomlKey(pair.name)}=${JSON.stringify(pair.value)}`).join(",")}}`;
}

/**
 * The patterns a stdio server's variables pass: the default loader patterns always, and what the operator's
 * `SEATD_ENV_DENYLIST` in the translator's environment adds to them. Never the interpreter variables
 * `SEATD_EXEC_POLICY=profiles` adds for a seat: a server's interpreter settings come from the person's own MCP
 * configuration. A list the daemon would refuse leaves the default alone.
 */
function stdioDenylistOf(env: Environment): readonly string[] {
  const configured = configuredEnvDenylistOf(env);
  if (!configured.ok || configured.value === undefined) {
    return DEFAULT_ENV_DENYLIST;
  }
  return [...DEFAULT_ENV_DENYLIST, ...configured.value];
}

function isStrippedStdioEnv(name: string, denylist: readonly string[]): boolean {
  if (!SAFE_ENV_NAME.test(name)) {
    return true;
  }
  return isDenied(name, denylist) || isInSeatdNamespace(name) || name.startsWith(SLOT_PREFIX);
}

/**
 * How long Codex waits for a call on one of Desktop's own servers: a year, as Codex has a limit for every call and no
 * word for none. Such a call can wait for the person, and ends when they answer, or stop the turn.
 */
const DESKTOP_CALL_SECONDS = 31_536_000;

interface CodexMcpLaunch {
  readonly args: string[];
  readonly env: Record<string, string>;
}

interface McpEncodeState {
  readonly denylist: readonly string[];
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
  const kept = server.env.filter((pair) => !isStrippedStdioEnv(pair.name, state.denylist));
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
 * for `codex app-server`, each server under a name Codex can take (`codexServerNamesOf`). Connector secrets and
 * settings live in synthetic `CODEX_MCP_ENV_<n>` / `CODEX_MCP_HDR_<n>` slots (`0400` in `/proc/<pid>/environ`, never on
 * `argv` and never overriding `codex app-server`'s own environment), and a server's loader variables (the seats'
 * default denylist, `LD_*`, `DYLD_*`, `BASH_FUNC_*`, with what `env`'s configured denylist adds), every variable in
 * seatd's namespace (`SEATD_*`, `TORAD_*`) and the slots' own names are stripped, by the environment contract.
 *
 * Codex hands its own environment to every command the model runs, so each slot is given an empty value there
 * (`shell_environment_policy.set.<slot>=""`). A `set` entry is one key added to the user's own policy: their
 * `exclude` and `set`, from whichever config layer, stay as they wrote them, where an `exclude` override would
 * replace their list. Codex itself still reads the slots from its own environment.
 *
 * `desktopServers` names those of `servers` that are Desktop's own, whose calls may wait for the person.
 */
function codexMcpLaunchOf(
  servers: readonly AcpMcpServer[],
  env: Environment = {},
  desktopServers: readonly string[] = [],
): CodexMcpLaunch {
  const state: McpEncodeState = {
    denylist: stdioDenylistOf(env),
    args: [],
    envEntries: [],
    headerSlot: 0,
    stdioEnvSlot: 0,
  };
  for (const server of servers) {
    const base = `mcp_servers.${server.name}`;
    if ("url" in server) {
      encodeHttpMcpServer(base, server, state);
    } else {
      encodeStdioMcpServer(base, server, state);
    }
  }
  for (const name of desktopServers) {
    state.args.push("-c", `mcp_servers.${name}.tool_timeout_sec=${DESKTOP_CALL_SECONDS}`);
  }
  for (const [slot] of state.envEntries) {
    state.args.push("-c", `shell_environment_policy.set.${slot}=""`);
  }
  return { args: state.args, env: Object.fromEntries(state.envEntries) };
}

export type { CodexMcpLaunch };
export { codexMcpLaunchOf };
