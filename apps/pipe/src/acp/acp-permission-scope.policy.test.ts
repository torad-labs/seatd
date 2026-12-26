import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { type LaunchRules, START_SESSION } from "./acp-launch-rules.policy.ts";
import type { PermissionRule } from "./acp-permission-rule.policy.ts";
import {
  launchRulesOf,
  leftOutNoticeOf,
  type PermissionScope,
  permissionScopeOf,
  permissionsReadOf,
} from "./acp-permission-scope.policy.ts";

/*
 * What a `permissions` write sets (#135). A rule or a folder the session cannot read never widens the scope and never
 * costs the write the rules beside it: a grant is left out, and a `deny` or an `ask` asks of every call it may be
 * about. Only a write with a kind the session does not know sets nothing.
 */

const HOME = "/home/zq";
const NOT_TEXT = 7;

function readOf(permissions: JsonRecord): PermissionScope {
  const scope = permissionScopeOf({ permissions }, HOME);
  if (scope === undefined) {
    throw new Error("the write was refused");
  }
  return scope;
}

function textsOf(rules: readonly PermissionRule[]): readonly string[] {
  return rules.map(({ text }) => text);
}

test("an allow rule or a folder that cannot be read is left out, and the rest of the write holds", () => {
  for (const [name, permissions] of [
    ["a path whose root is not said", { allow: ["Read(/src/**)"] }],
    ["a path out of the work folder", { allow: ["Read(./../other/**)"] }],
    ["a bracket glob", { allow: ["Read(//data/[ab]/**)"] }],
    ["a specifier on a tool with none to read", { allow: ["Task(reviewer)"] }],
    ["a rule that is not text", { allow: [NOT_TEXT] }],
    ["a list that is none", { allow: "Bash" }],
    ["a relative folder grant", { additionalDirectories: ["work/other"] }],
    ["a folder grant that is not text", { additionalDirectories: [null] }],
  ] as const) {
    const scope = readOf({ ...permissions, deny: ["WebFetch"] });
    expect(scope, name).toMatchObject({ allow: [], ask: [], folders: [] });
    expect(textsOf(scope.deny), name).toEqual(["WebFetch"]);
  }
  const mixed = readOf({ allow: ["Bash", "Task(x)", "Edit"], additionalDirectories: ["other", "/data"] });
  expect(textsOf(mixed.allow)).toEqual(["Bash", "Edit"]);
  expect(mixed.folders).toEqual(["/data"]);
});

test("a deny or an ask that cannot be read asks of every call it may be about, whatever the write allows", () => {
  for (const [rule, asked] of [
    ["Read(//data/{a,b}/**)", "Read"],
    ["Bash(git * main)", "Bash"],
    ["mcp__files__read(x)", "mcp__files__read"],
    ["mcp__files__re*", "mcp__files__*"],
    [`${START_SESSION} `, "mcp__ccd_session__*"],
    ["mcp__files*", "*"],
    ["Bash *", "*"],
    ["", "*"],
    [NOT_TEXT, "*"],
  ] as const) {
    for (const kind of ["deny", "ask"]) {
      const scope = readOf({ allow: ["Bash"], [kind]: ["WebFetch", rule] });
      expect(textsOf(scope.ask), `${kind} ${rule}`).toContain(asked);
      expect(textsOf(scope.deny), `${kind} ${rule}`).not.toContain(asked);
      expect(textsOf(scope.allow), `${kind} ${rule}`).toEqual(["Bash"]);
    }
  }
  expect(textsOf(readOf({ deny: "Bash" }).ask)).toEqual(["*"]);
});

test("each rule not applied as written is reported, and the person reads what holds instead", () => {
  const read = permissionsReadOf(
    { permissions: { allow: ["Task(x)", "Bash"], deny: ["Bash(a * b)", NOT_TEXT] } },
    HOME,
  );
  if (read.kind !== "scope") {
    throw new Error(read.reason);
  }
  expect(leftOutNoticeOf(read.leftOut).split("\n").slice(1)).toEqual([
    "allow Task(x): left out, so you are asked about what it would allow",
    "deny Bash(a * b): you are asked about every Bash call instead",
    "deny 7: you are asked about every call instead",
  ]);
});

test("a kind the session does not know may forbid what the rest allows, so such a write sets nothing", () => {
  expect(permissionsReadOf({ permissions: { allow: ["Bash"], defaultMode: "plan" } }, HOME)).toEqual({
    kind: "refused",
    reason: "Permission kinds refused: defaultMode.",
  });
});

test("a home path is read only where the home is known", () => {
  const permissions = { additionalDirectories: ["~/x"], deny: ["Read(~/.ssh/**)"] };
  for (const home of [undefined, "relative/home"]) {
    const scope = permissionScopeOf({ permissions }, home);
    expect(scope?.folders).toEqual([]);
    expect(textsOf(scope?.ask ?? [])).toEqual(["Read"]);
  }
  expect(readOf(permissions).folders).toEqual(["/home/zq/x"]);
});

function launchOf(permissions: JsonRecord): LaunchRules {
  return launchRulesOf(readOf(permissions));
}

test("a scope's launch rules: whether the launch tool, or its whole server, is asked or denied", () => {
  expect(launchOf({ ask: ["mcp__ccd_session__*"] })).toEqual({ shouldAsk: true, isDenied: false });
  expect(launchOf({ deny: ["mcp__ccd_session"] })).toEqual({ shouldAsk: false, isDenied: true });
  expect(launchOf({ allow: [START_SESSION] })).toEqual({ shouldAsk: false, isDenied: false });
  expect(launchOf({ deny: [`${START_SESSION}*`] })).toEqual({ shouldAsk: true, isDenied: false });
  expect(launchOf({ deny: [NOT_TEXT] })).toEqual({ shouldAsk: true, isDenied: false });
});
