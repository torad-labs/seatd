import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { type LaunchRules, START_SESSION } from "./acp-launch-rules.policy.ts";
import { launchRulesOf, permissionScopeOf, permissionsRefusalOf } from "./acp-permission-scope.policy.ts";

/*
 * Which `permissions` writes the translator takes (#135): a write it cannot honor whole is refused whole, so an earlier
 * scope stays in force and Desktop is told, by kind and key, never by a rule or a folder.
 */

const HOME = "/home/zq";
const NOT_TEXT = 7;

test("a single unsupported rule or malformed grant rejects the entire permission write", () => {
  for (const [name, permissions] of [
    ["a relative path rule", { allow: ["Read(./src/**)"] }],
    ["a single-slash path rule, whose root is not said", { allow: ["Read(/src/**)"] }],
    ["a bracket glob", { deny: ["Read(//data/[ab]/**)"] }],
    ["a brace glob", { deny: ["Read(//data/{a,b}/**)"] }],
    ["a Bash glob inside the command", { deny: ["Bash(git * main)"] }],
    ["a specifier on a tool with none to read", { allow: ["Task(reviewer)"] }],
    ["a specifier on an MCP tool", { allow: ["mcp__files__read(x)"] }],
    ["a rule that is not text", { allow: [NOT_TEXT] }],
    ["a rule with a space after the name", { ask: [`${START_SESSION} `] }],
    ["a launch rule with a trailing glob", { ask: [`${START_SESSION}*`] }],
    ["a relative folder grant", { additionalDirectories: ["work/other"] }],
    ["a folder grant that is not text", { additionalDirectories: [null] }],
    ["a kind that is not a list", { deny: "Bash" }],
    ["a kind it does not take", { defaultMode: "plan" }],
  ] as const) {
    expect(permissionScopeOf({ permissions }, HOME), name).toBeUndefined();
  }
});

test("a home path is refused where no home is known, and taken where one is", () => {
  const permissions = { additionalDirectories: ["~/x"], deny: ["Read(~/.ssh/**)"] };
  expect(permissionScopeOf({ permissions }, undefined)).toBeUndefined();
  expect(permissionScopeOf({ permissions }, "relative/home")).toBeUndefined();
  expect(permissionScopeOf({ permissions }, HOME)?.folders).toEqual(["/home/zq/x"]);
});

test("a refusal names kinds, never a rule or a folder", () => {
  const text = permissionsRefusalOf(
    {
      permissions: { allow: ["Read(./zq-secret/**)"], additionalDirectories: ["zq-folder"], mode: NOT_TEXT },
      other: NOT_TEXT,
    },
    HOME,
  );
  expect(text).toStartWith("Unsupported permissions; no settings changed.");
  expect(text).toContain("additionalDirectories, allow");
  expect(text).toContain("Permission kinds refused: mode.");
  expect(text).toContain("none applied: other.");
  expect(text).not.toContain("zq-");
});

function launchOf(permissions: JsonRecord): LaunchRules | undefined {
  const scope = permissionScopeOf({ permissions }, HOME);
  if (scope === undefined) {
    return undefined;
  }
  return launchRulesOf(scope);
}

test("a scope's launch rules: whether the launch tool, or its whole server, is asked or denied", () => {
  expect(launchOf({ ask: ["mcp__ccd_session__*"] })).toEqual({ shouldAsk: true, isDenied: false });
  expect(launchOf({ deny: ["mcp__ccd_session"] })).toEqual({ shouldAsk: false, isDenied: true });
  expect(launchOf({ allow: [START_SESSION] })).toEqual({ shouldAsk: false, isDenied: false });
});
