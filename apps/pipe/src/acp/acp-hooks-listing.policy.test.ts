import { expect, test } from "bun:test";
import type { SettingsScope, SettingsSource } from "./acp-hook-settings.policy.ts";
import { hooksListingOf } from "./acp-hooks-listing.policy.ts";
import { parseJsonRecordLine } from "./acp-json.policy.ts";

/*
 * The hooks Desktop is told a session has are the ones it runs, as Claude Code 2.1.358 lists its own: where each came
 * from, its matcher, timeout and background run; never one the session leaves out, and the policy that keeps it out.
 */

function source(scope: SettingsScope, text: string): SettingsSource {
  return { origin: scope, scope, settings: parseJsonRecordLine(text) };
}

function stopHook(command: string, extra = ""): string {
  return `{${extra}"hooks": {"Stop": [{"hooks": [{"type": "command", "command": "${command}"}]}]}}`;
}

const NO_POLICY = {
  disabledByPolicy: false,
  managedOnly: false,
  pluginOnly: false,
  allDisabled: false,
  policyHookCount: 0,
};

test("each hook the session runs is listed with its settings file; a prompt hook and an event agy lacks are not", () => {
  const listing = hooksListingOf([
    source(
      "user",
      `{"hooks": {
        "PreToolUse": [{"matcher": "Bash", "hooks": [{"type": "command", "command": "check\\n  it", "timeout": 5}]}],
        "Stop": [{"hooks": [{"type": "command", "command": "note", "async": true}, {"type": "prompt", "prompt": "Done?"}]}],
        "Notification": [{"hooks": [{"type": "command", "command": "ring"}]}]
      }}`,
    ),
    source("project", stopHook("project")),
  ]);
  const fromUser = {
    source: "userSettings",
    sourceLabel: "User settings (~/.claude/settings.json)",
    type: "command",
    contentLabel: "Command",
  };
  expect(listing).toMatchObject({
    events: [
      { name: "PreToolUse", supportsMatcher: true, hookCount: 1 },
      { name: "Stop", supportsMatcher: false, hookCount: 2 },
    ],
    policy: NO_POLICY,
  });
  expect(listing.hooks).toEqual([
    {
      ...fromUser,
      event: "PreToolUse",
      matcher: "Bash",
      displayText: "check it",
      commandText: "check\n  it",
      timeout: 5,
    },
    {
      ...fromUser,
      event: "Stop",
      matcher: "",
      displayText: "note",
      commandText: "note",
      runsInBackground: true,
    },
    expect.objectContaining({ event: "Stop", source: "projectSettings", commandText: "project" }),
  ]);
});

test.each([
  [
    "a managed file that allows managed hooks alone",
    [source("managed", stopHook("org", '"allowManagedHooksOnly": true, ')), source("user", stopHook("mine"))],
    ["org"],
    { ...NO_POLICY, managedOnly: true, policyHookCount: 1 },
  ],
  [
    "a managed file that turns all hooks off",
    [source("managed", stopHook("org", '"disableAllHooks": true, ')), source("user", stopHook("mine"))],
    [],
    { ...NO_POLICY, disabledByPolicy: true, allDisabled: true },
  ],
  [
    "a user file that turns hooks off",
    [source("user", stopHook("mine", '"disableAllHooks": true, '))],
    [],
    { ...NO_POLICY, allDisabled: true },
  ],
] as const)(
  "%s keeps the hooks it silences out of the listing, which says why",
  (_what, sources, commands, policy) => {
    expect(hooksListingOf(sources)).toMatchObject({
      hooks: commands.map((commandText) => ({ commandText })),
      policy,
    });
  },
);
