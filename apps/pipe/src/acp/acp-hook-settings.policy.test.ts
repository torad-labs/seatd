import { expect, test } from "bun:test";
import {
  commandsFor,
  hookTableOf,
  jsonObjectOf,
  matcherTakes,
  mergeHookSources,
  type SettingsScope,
  type SettingsSource,
  settingsFlagValuesOf,
} from "./acp-hook-settings.policy.ts";

/*
 * Claude Code's hook schema as the bridge reads it: event to matcher groups to command hooks with a timeout in seconds,
 * every source's groups kept in source order (Splice's overlays merge by concatenation, never replacement),
 * `disableAllHooks` and managed-only honored, and Desktop's `--settings` found among Claude's own options. Settings
 * are written as the JSON text they are on disk.
 */

const TIMEOUT_DEFAULT_MS = 60_000;
const FIFTEEN_SECONDS_MS = 15_000;
const OVERLONG_MATCHER_CHARS = 300;
const SEQUENTIAL_REPEAT_COUNT = 12;

/** A settings file whose `event` runs one command hook. */
function onEvent(event: string, command: string, extra = ""): string {
  return `{${extra}"hooks": {"${event}": [{"hooks": [{"type": "command", "command": "${command}"}]}]}}`;
}

function source(origin: string, text: string | undefined, scope: SettingsScope = "user"): SettingsSource {
  return { origin, isManaged: scope === "managed", scope, settings: jsonObjectOf(text) };
}

function commandNames(
  table: ReturnType<typeof hookTableOf>,
  event: "SessionStart" | "Stop" | "UserPromptSubmit",
): readonly string[] {
  return commandsFor(table, { event }).map((hook) => hook.command);
}

test("a settings file's command hooks are read per event with their matcher and timeout; other hook kinds are left out", () => {
  const table = hookTableOf(
    jsonObjectOf(`{"hooks": {
      "SessionStart": [{"matcher": "startup", "hooks": [{"type": "command", "command": "/state/door-start.sh", "timeout": 15}]}],
      "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "/state/login.sh"}, {"type": "command", "command": "log-prompt", "async": true}]}],
      "Stop": [{"hooks": [{"type": "prompt", "prompt": "Is the work done?"}]}],
      "Notification": [{"hooks": [{"type": "command", "command": "notify-send hi"}]}],
      "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "  "}]}]
    }}`),
  );
  expect(Object.keys(table)).toEqual(["SessionStart", "UserPromptSubmit"]);
  expect(commandsFor(table, { event: "SessionStart", subject: "startup" })).toEqual([
    { command: "/state/door-start.sh", timeoutMs: FIFTEEN_SECONDS_MS, hasOwnTimeout: true, isAsync: false },
  ]);
  expect(commandsFor(table, { event: "SessionStart", subject: "resume" })).toEqual([]);
  expect(commandsFor(table, { event: "UserPromptSubmit" })).toEqual([
    { command: "/state/login.sh", timeoutMs: TIMEOUT_DEFAULT_MS, hasOwnTimeout: false, isAsync: false },
    { command: "log-prompt", timeoutMs: TIMEOUT_DEFAULT_MS, hasOwnTimeout: false, isAsync: true },
  ]);
  expect(hookTableOf(undefined)).toEqual({});
  expect(hookTableOf(jsonObjectOf('{"hooks": "nope"}'))).toEqual({});
});

test("sources merge in order, each event's groups appended, so an extra-settings overlay adds to the user's hooks", () => {
  const extra = `{"hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "command": "splice peer attach --hook"}]}],
    "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "login"}]}]
  }}`;
  const merged = mergeHookSources([
    source("user", onEvent("SessionStart", "user-start")),
    source("missing", undefined),
    source("extra", extra),
  ]);
  expect(commandNames(merged, "SessionStart")).toEqual(["user-start", "splice peer attach --hook"]);
  expect(commandNames(merged, "UserPromptSubmit")).toEqual(["login"]);
});

test("lower-authority disableAllHooks never silences higher tiers", () => {
  const managed = source("managed", onEvent("Stop", "managed"), "managed");
  const extra = source("extra", onEvent("Stop", "extra"), "extra");
  const user = source("user", onEvent("Stop", "user"), "user");
  const local = source("local", onEvent("Stop", "local"), "local");
  const project = source("project", onEvent("Stop", "project"), "project");

  expect(
    commandNames(
      mergeHookSources([
        managed,
        extra,
        user,
        local,
        source("project", '{"disableAllHooks": true}', "project"),
      ]),
      "Stop",
    ),
  ).toEqual(["managed", "extra", "user", "local"]);
  expect(
    commandNames(
      mergeHookSources([
        managed,
        extra,
        user,
        project,
        source("local", '{"disableAllHooks": true}', "local"),
      ]),
      "Stop",
    ),
  ).toEqual(["managed", "extra", "user"]);
  expect(
    commandNames(
      mergeHookSources([
        managed,
        extra,
        user,
        local,
        project,
        source("user", '{"disableAllHooks": true}', "user"),
      ]),
      "Stop",
    ),
  ).toEqual(["managed", "extra"]);
});

test("managed policy always wins over lower-tier disableAllHooks", () => {
  const managedOnly = source(
    "managed",
    onEvent("Stop", "managed", '"allowManagedHooksOnly": true, '),
    "managed",
  );
  const extra = source("extra", onEvent("Stop", "extra"), "extra");
  const user = source("user", onEvent("Stop", "user"), "user");

  expect(
    commandNames(
      mergeHookSources([
        managedOnly,
        extra,
        user,
        source("project", '{"disableAllHooks": true}', "project"),
        source("user", '{"disableAllHooks": true}', "user"),
      ]),
      "Stop",
    ),
  ).toEqual(["managed"]);
  expect(mergeHookSources([source("managed", '{"disableAllHooks": true}', "managed"), extra, user])).toEqual(
    {},
  );
});

test("a tool matcher is a whole-name pattern; absent, empty and * take every tool, and unsafe or bad patterns only match literally", () => {
  expect(matcherTakes(undefined, "Bash")).toBe(true);
  expect(matcherTakes("", "Bash")).toBe(true);
  expect(matcherTakes("*", "Bash")).toBe(true);
  expect(matcherTakes("Bash", "Bash")).toBe(true);
  expect(matcherTakes("Bash", "BashOutput")).toBe(false);
  expect(matcherTakes("Edit|Write", "Write")).toBe(true);
  expect(matcherTakes("mcp__.*", "mcp__github__search")).toBe(true);
  expect(matcherTakes("(?:foo_)+tool", "foo_foo_tool")).toBe(true);
  expect(matcherTakes("(?:Read)|(?:Write)|(?:Edit)|(?:Bash)|(?:Grep)", "Bash")).toBe(true);
  expect(matcherTakes("mcp__.*?__.*?__.*?", "mcp__a__b__c")).toBe(true);
  expect(matcherTakes("(", "(")).toBe(true);
  expect(matcherTakes("(", "Bash")).toBe(false);
  // Nested, optional-repeated, and sequential repeating patterns fall back to literal matching without backtracking.
  expect(matcherTakes("(a+)+", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!")).toBe(false);
  expect(matcherTakes("(a|a)+", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!")).toBe(false);
  expect(matcherTakes("((a?)a?)+b", "aaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
  expect(matcherTakes(`${"a*".repeat(SEQUENTIAL_REPEAT_COUNT)}b`, "aaaaaaaaaaaaaaaaaaaaaaaa")).toBe(false);
  expect(matcherTakes("(a+)+", "(a+)+")).toBe(true);
  expect(matcherTakes("a".repeat(OVERLONG_MATCHER_CHARS), "a".repeat(OVERLONG_MATCHER_CHARS))).toBe(true);
  const table = hookTableOf(
    jsonObjectOf(`{"hooks": {"PreToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "bash-only"}]},
      {"hooks": [{"type": "command", "command": "every-tool"}]}
    ]}}`),
  );
  expect(commandsFor(table, { event: "PreToolUse", subject: "Read" }).map((hook) => hook.command)).toEqual([
    "every-tool",
  ]);
});

test("Desktop's --settings values are found in either spelling among Claude's options, never after --", () => {
  expect(
    settingsFlagValuesOf([
      "--model=x",
      "--settings",
      "/tmp/desktop.json",
      '--settings={"hooks":{}}',
      "--settings=",
      "--",
      "--settings=/operand.json",
    ]),
  ).toEqual(["/tmp/desktop.json", '{"hooks":{}}']);
  expect(settingsFlagValuesOf(["--settings"])).toEqual([]);
});
