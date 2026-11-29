import { base, env, IDENTITY, type Row, TOKEN_LENGTH, TRUSTED_PATH } from "./_spawn-env-base.ts";

export const droppedKeyRows: readonly Row[] = [
  {
    name: "ordinary caller keys and language/tool configuration pass through",
    request: {
      ...base,
      callerEnv: env(
        ["HOME", "/home/u"],
        ["NODE_PATH", "/work/js"],
        ["PYTHONPATH", "/work/py"],
        ["BUN_OPTIONS", "--preload /work/start.ts"],
        ["GEM_HOME", "/work/gems"],
        ["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"],
        ["CODEX_HOME", "/home/u/.codex-head"],
      ),
    },
    expected: env(
      ["HOME", "/home/u"],
      ["NODE_PATH", "/work/js"],
      ["PYTHONPATH", "/work/py"],
      ["BUN_OPTIONS", "--preload /work/start.ts"],
      ["GEM_HOME", "/work/gems"],
      ["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"],
      ["CODEX_HOME", "/home/u/.codex-head"],
      ...IDENTITY,
      ["PATH", TRUSTED_PATH],
    ),
  },
  {
    name: "invalid variable names cannot bypass daemon-owned keys or set another variable",
    request: {
      ...base,
      callerEnv: env(
        ["PATH=/tmp/x", ":/usr/bin"],
        ["SEATD_SEAT_TOKEN=", "f".repeat(TOKEN_LENGTH)],
        ["LANG=C", "x"],
        ["", "x"],
        ["X=\u0000", "v"],
        ["LANG", "C"],
      ),
    },
    expected: env(["LANG", "C"], ...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "a harness session's own identity, model and effort never reach a seat started from inside it",
    request: {
      ...base,
      callerEnv: env(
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
        ["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"],
        ["LANG", "C"],
      ),
    },
    expected: env(["CLAUDE_CONFIG_DIR", "/home/u/.claude-head"], ["LANG", "C"], ...IDENTITY, [
      "PATH",
      TRUSTED_PATH,
    ]),
  },
  {
    name: "the loader and imported-function prefixes are stripped by default",
    request: {
      ...base,
      callerEnv: env(
        ["LD_PRELOAD", "/x.so"],
        ["LD_LIBRARY_PATH", "/x"],
        ["DYLD_INSERT_LIBRARIES", "/x"],
        ["BASH_FUNC_ls%%", "() { echo x; }"],
        ["LANG", "C"],
      ),
    },
    expected: env(["LANG", "C"], ...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "the operator can replace the denylist with exact names and prefixes",
    request: {
      ...base,
      envDenylist: ["NODE_OPTIONS", "APP_SECRET_*"],
      callerEnv: env(
        ["NODE_OPTIONS", "--require /x"],
        ["NODE_PATH", "/work/js"],
        ["APP_SECRET_TOKEN", "secret"],
        ["LD_LIBRARY_PATH", "/work/lib"],
      ),
    },
    expected: env(["NODE_PATH", "/work/js"], ["LD_LIBRARY_PATH", "/work/lib"], ...IDENTITY, [
      "PATH",
      TRUSTED_PATH,
    ]),
  },
  {
    name: "an empty denylist admits loader variables but cannot grant daemon identity or authority",
    request: {
      ...base,
      envDenylist: [],
      callerEnv: env(
        ["LD_PRELOAD", "/work/lib.so"],
        ["SEATD_ROOT", "/private"],
        ["SEATD_HOST_TOKEN", "secret"],
        ["SEATD_HARNESS_PROFILES_FILE", "/private/profiles"],
        ["TORAD_FLEET_FUTURE_PATH", "/private"],
        ["TORAD_SEATD_HARNESS_PROFILES", "[]"],
        ["TORAD_SEAT_MEMORY_MAX", "80%"],
        ["TORAD_ATTACH_TOKEN", "b".repeat(TOKEN_LENGTH)],
      ),
    },
    expected: env(["LD_PRELOAD", "/work/lib.so"], ...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "a denylist the operator replaces cannot let seatd's former names through",
    request: {
      ...base,
      envDenylist: ["NODE_OPTIONS"],
      callerEnv: env(
        ["TORAD_SEATD_MAX_SEATS", "1"],
        ["TORAD_SEAT_MEMORY_HIGH", "50%"],
        ["TORAD_ATTACH_TOKEN", "b".repeat(TOKEN_LENGTH)],
        ["TORAD_RUN", "1"],
      ),
    },
    expected: env(["TORAD_RUN", "1"], ...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
  {
    name: "the service manager's variables, which the config adds to the denylist, never reach the seat",
    request: {
      ...base,
      envDenylist: ["LD_*", "MANAGER_SOCKET", "MANAGER_RUN"],
      callerEnv: env(["MANAGER_SOCKET", "/private/notify"], ["MANAGER_RUN", "private"], ["LANG", "C"]),
    },
    expected: env(["LANG", "C"], ...IDENTITY, ["PATH", TRUSTED_PATH]),
  },
];
