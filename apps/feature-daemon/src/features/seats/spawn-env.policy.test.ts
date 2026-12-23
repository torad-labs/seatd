import { describe, expect, test } from "bun:test";
import {
  base,
  CALLER_RUNTIME,
  CONTAINED,
  CONTAINMENT_VARIABLES,
  env,
  IDENTITY,
  TOKEN_LENGTH,
  TRUSTED_PATH,
} from "./_spawn-env-base.ts";
import { buildSpawnEnv, isSeatEnvKeyDelivered } from "./spawn-env.policy.ts";

const assigned = env(...IDENTITY, ["PATH", TRUSTED_PATH]);

test("a nested launch keeps program configuration, not session identity or loader hooks", () => {
  const tooling = env(
    ["LANG", "C"],
    ["HOME", "/home/u"],
    ["NODE_PATH", "/work/js"],
    ["PYTHONPATH", "/work/py"],
    ["BUN_OPTIONS", "--preload /work/start.ts"],
    ["GEM_HOME", "/work/gems"],
    ["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"],
    ["CODEX_HOME", "/home/u/.codex-head"],
    ["__proto__", "x"],
  );
  const callerEnv = {
    ...tooling,
    ...env(
      ["PATH=/tmp/x", ":/usr/bin"],
      ["SEATD_SEAT_TOKEN=", "f".repeat(TOKEN_LENGTH)],
      ["LANG=C", "x"],
      ["", "x"],
      ["X=\u0000", "v"],
      ["X\u0000", "v"],
      ["LD_PRELOAD", "/x.so"],
      ["LD_LIBRARY_PATH", "/x"],
      ["DYLD_INSERT_LIBRARIES", "/x"],
      ["BASH_FUNC_ls%%", "() { echo x; }"],
      ["CLAUDECODE", "1"],
      ["CLAUDE_PID", "4242"],
      ["CLAUDE_CODE_SESSION_ID", "f7511b89"],
      ["CLAUDE_CODE_CHILD_SESSION", "1"],
      ["CLAUDE_CODE_SESSION_ATTENDED", "1"],
      ["CLAUDE_CODE_ENTRYPOINT", "cli"],
      ["CLAUDE_CODE_EXECPATH", "/x/claude"],
      ["CLAUDE_CODE_MESSAGING_SOCKET", "/run/user/1000/cc-socks/1.sock"],
      ["CLAUDE_CODE_MESSAGING_TOKEN", "t"],
      ["CLAUDE_CODE_SHELL_PREFIX", "shell-wrapper run"],
      ["CLAUDE_RESTART_WRAPPED", "1"],
      ["CLAUDE_EFFORT", "xhigh"],
      ["ANTHROPIC_MODEL", "claude-fable-5-1"],
    ),
  };
  const started = buildSpawnEnv({ ...base, callerEnv });
  expect(Object.getPrototypeOf(started)).toBe(Object.prototype);
  expect(Object.hasOwn(started, "__proto__")).toBe(true);
  expect(started).toEqual({ ...tooling, ...assigned });
});

test("replacing or clearing the denylist never delegates daemon authority, under either spelling", () => {
  const allowed = env(["NODE_PATH", "/work/js"], ["LD_LIBRARY_PATH", "/work/lib"], ["TORAD_RUN", "1"]);
  const optional = env(
    ["NODE_OPTIONS", "--require /x"],
    ["APP_SECRET_TOKEN", "secret"],
    ["MANAGER_SOCKET", "/private/notify"],
    ["MANAGER_RUN", "private"],
  );
  const callerEnv = {
    ...allowed,
    ...optional,
    ...env(
      ["SEATD_ROOT", "/private"],
      ["SEATD_HOST_TOKEN", "secret"],
      ["SEATD_HARNESS_PROFILES_FILE", "/private/profiles"],
      ["TORAD_FLEET_FUTURE_PATH", "/private"],
      ["TORAD_SEATD_HARNESS_PROFILES", "[]"],
      ["TORAD_SEAT_MEMORY_MAX", "80%"],
      ["TORAD_ATTACH_TOKEN", "b".repeat(TOKEN_LENGTH)],
      ["TORAD_SEATD_MAX_SEATS", "1"],
      ["TORAD_SEAT_MEMORY_HIGH", "50%"],
    ),
  };
  const envDenylist = ["NODE_OPTIONS", "APP_SECRET_*", "MANAGER_SOCKET", "MANAGER_RUN"];
  expect(buildSpawnEnv({ ...base, callerEnv, envDenylist })).toEqual({ ...allowed, ...assigned });
  expect(buildSpawnEnv({ ...base, callerEnv, envDenylist: [] })).toEqual({
    ...allowed,
    ...optional,
    ...assigned,
  });
});

test("launch identity wins, and containment takes ownership of even an unset variable only when capped", () => {
  const callerEnv = {
    ...CALLER_RUNTIME,
    ...env(
      ["TORAD_SEAT", "eli-2"],
      ["SEATD_SEAT", "eli-3"],
      ["TORAD_SEAT_TOKEN", "forged"],
      ["SEATD_SEAT_TOKEN", "forged-too"],
      ["PATH", "/tmp/evil"],
      ["TORAD_SEAT_MODEL", "forged"],
      ["SEATD_SEAT_MODEL", "forged-too"],
    ),
  };
  const request = { ...base, callerEnv, model: "opus" };
  const modeled = { ...assigned, ...env(["SEATD_SEAT_MODEL", "opus"], ["TORAD_SEAT_MODEL", "opus"]) };
  expect(buildSpawnEnv({ ...request, model: "  " })).toEqual({ ...assigned, ...CALLER_RUNTIME });
  expect(buildSpawnEnv({ ...request, containment: CONTAINED })).toEqual({ ...modeled, ...CONTAINED.env });
  const partial = { ...CONTAINED, env: env(["CONTAINMENT_RUNTIME", "/run/daemon"]) };
  expect(buildSpawnEnv({ ...request, containment: partial })).toEqual({ ...modeled, ...partial.env });
});

const ENDPOINT_KEYS: readonly string[] = [
  "QUILL_BASE_URL",
  "OPENAI_BASE_URL",
  "HOME",
  "PATH",
  "TORAD_SEAT",
  "TORAD_SEAT_TOKEN",
  "TORAD_SEAT_MODEL",
  "SEATD_SEAT",
  "SEATD_SEAT_TOKEN",
  "SEATD_SEAT_MODEL",
  ...CONTAINMENT_VARIABLES,
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "BUN_BE_BUN",
  "NPM_CONFIG_REGISTRY",
  "BUN_INSTALL_CACHE_DIR",
  "PYTHONPATH",
  "BASH_FUNC_ls%%",
  "CORECLR_PROFILER_PATH_64",
  "TORAD_FLEET_ROOT",
  "SEATD_ROOT",
  "TORAD_SEATD_HARNESS_PROFILES",
  "TORAD_SEAT_MEMORY_MAX",
  "TORAD_ATTACH_TOKEN",
  "QUILL_BASE_URL=http",
  "",
];

/** What the delivery check is told: the containment's variables, with the default denylist. */
const DELIVERY: { readonly containmentVariables: readonly string[] } = {
  containmentVariables: CONTAINMENT_VARIABLES,
};

describe("a key a seat's start delivers as it was set", () => {
  const value = "http://127.0.0.1:8080/v1";
  const callerEnv = Object.fromEntries(ENDPOINT_KEYS.map((key) => [key, value]));

  test("only admitted endpoint variables keep their value in the capped launch", () => {
    const started = buildSpawnEnv({ ...base, callerEnv, model: "m", containment: CONTAINED });
    const delivered = ENDPOINT_KEYS.filter((key) => started[key] === value);
    expect(ENDPOINT_KEYS.filter((key) => isSeatEnvKeyDelivered(key, DELIVERY))).toEqual(delivered);
    expect(delivered).toEqual([
      "QUILL_BASE_URL",
      "OPENAI_BASE_URL",
      "HOME",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "BUN_BE_BUN",
      "NPM_CONFIG_REGISTRY",
      "BUN_INSTALL_CACHE_DIR",
      "PYTHONPATH",
      "CORECLR_PROFILER_PATH_64",
    ]);
  });

  test("a custom denylist replaces the defaults but never permits daemon identity or containment", () => {
    const denylist = ["QUILL_*", "PYTHONPATH"];
    const started = buildSpawnEnv({ ...base, callerEnv, envDenylist: denylist, containment: CONTAINED });
    const delivered = ENDPOINT_KEYS.filter((key) => started[key] === value);
    expect(delivered).toContain("LD_PRELOAD");
    expect(delivered).not.toContain("QUILL_BASE_URL");
    expect(delivered).not.toContain("PYTHONPATH");
    expect(ENDPOINT_KEYS.filter((key) => isSeatEnvKeyDelivered(key, { ...DELIVERY, denylist }))).toEqual(
      delivered,
    );
  });
});
