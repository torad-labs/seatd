import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { type CallFacts, callFactsOf } from "./acp-permission-call.policy.ts";
import { folderPlacesOf, type RuleVerdict, ruleVerdictOf } from "./acp-permission-rules.policy.ts";
import { type PermissionScope, permissionScopeOf } from "./acp-permission-scope.policy.ts";

/*
 * What a permission rule must prove before it allows a call (#135), from `agy`'s own call as the drawer sees it: the
 * tool `agy` itself names, every place the call names at any depth, a folder bound when the rules were accepted, a
 * globstar that names no folder too, and a command the shell would not rewrite. The file system is the edge: `places`
 * is a table of links a test may move.
 */

const CWD = "/work/proj";

function scopeOf(permissions: JsonRecord): PermissionScope {
  const scope = permissionScopeOf({ permissions }, "/home/zq");
  if (scope === undefined) {
    throw new Error("the write was refused");
  }
  return scope;
}

function placeTable(links: Map<string, string>): (path: string) => string | undefined {
  return (path: string): string | undefined => {
    for (const [link, target] of links) {
      if (path === link || path.startsWith(`${link}/`)) {
        return `${target}${path.slice(link.length)}`;
      }
    }
    return path;
  };
}

function verdict(permissions: JsonRecord, facts: CallFacts, mode = "default"): RuleVerdict | undefined {
  const scope = scopeOf(permissions);
  const realPlaceOf = placeTable(new Map());
  const folders = folderPlacesOf([CWD, ...scope.folders], realPlaceOf);
  return ruleVerdictOf(facts, { scope, mode, cwd: CWD, folders, realPlaceOf });
}

const titledRead = callFactsOf("Read", {
  toolCallId: "t",
  kind: "other",
  title: "Read",
  rawInput: { path: "/work/proj/a" },
});

test("a card named only from its title is never allowed, and is still denied", () => {
  expect(titledRead.ownTool).toBeUndefined();
  expect(verdict({ allow: ["Read"] }, titledRead)).toBeUndefined();
  expect(verdict({}, titledRead, "plan")).toBeUndefined();
  expect(verdict({ deny: ["Read"] }, titledRead)).toBe("deny");
  expect(verdict({ ask: ["Read"] }, titledRead)).toBe("ask");
});

test("a deny names the tool agy names the call as, when its card names another", () => {
  const card = callFactsOf("Read", {
    toolCallId: "t",
    kind: "edit",
    title: "Read",
    rawInput: { path: "/work/proj/a" },
  });
  expect(card.ownTool).toBe("Edit");
  expect(verdict({ deny: ["Edit"] }, card)).toBe("deny");
  expect(verdict({ allow: ["Read", "Edit"] }, card)).toBeUndefined();
});

test("an MCP card is allowed only when agy named the call as an MCP call", () => {
  const relayed = wireObject([
    ["ServerName", "files"],
    ["ToolName", "read"],
  ]);
  const mcp = callFactsOf("mcp__files__read", { toolCallId: "t", name: "call_mcp_tool", rawInput: relayed });
  const shell = callFactsOf("mcp__files__read", { toolCallId: "t", name: "run_command", rawInput: relayed });
  expect(verdict({ allow: ["mcp__files"] }, mcp)).toBe("allow");
  expect(verdict({ allow: ["mcp__files"] }, shell)).toBeUndefined();
  expect(verdict({ deny: ["mcp__files"] }, shell)).toBe("deny");
});

test("a place named inside a structured argument must be allowed too", () => {
  const raw = { files: [{ path: "/work/proj/a" }, { path: "/work/other/b", content: "/etc/text" }] };
  const facts = callFactsOf("Read", { toolCallId: "t", name: "read_file", rawInput: raw });
  expect([...facts.paths].sort()).toEqual(["/work/other/b", "/work/proj/a"]);
  expect(verdict({ allow: ["Read(//work/proj/**)"] }, facts)).toBeUndefined();
  expect(verdict({}, facts)).toBeUndefined();
  expect(verdict({ deny: ["Read(//work/other/**)"] }, facts)).toBe("deny");
});

const read = (path: string): CallFacts => ({
  tool: "Read",
  ownTool: "Read",
  paths: [path],
  command: undefined,
  url: undefined,
});

test.each([
  [
    "a deny's globstar names no folder too",
    { deny: ["Read(//work/proj/**/notes.txt)"] },
    "/work/proj/notes.txt",
    "deny",
  ],
  [
    "a deny's globstar names any folders",
    { deny: ["Read(//work/proj/**/notes.txt)"] },
    "/work/proj/a/b/notes.txt",
    "deny",
  ],
  ["an allow's globstar names no folder too", { allow: ["Read(//data/**/x.md)"] }, "/data/x.md", "allow"],
  ["a globstar does not name a longer word", { allow: ["Read(//data/**/x.md)"] }, "/data/ax.md", undefined],
] as const)("%s", (_name, permissions, path, expected) => {
  expect(verdict(permissions, read(path))).toBe(expected);
});

test("a granted folder is bound when the rules are accepted: a link retargeted later grants nothing", () => {
  const links = new Map([["/work/granted", "/work/granted-real"]]);
  const realPlaceOf = placeTable(links);
  const scope = scopeOf({ additionalDirectories: ["/work/granted"] });
  const context = {
    scope,
    mode: "default",
    cwd: CWD,
    folders: folderPlacesOf([CWD, ...scope.folders], realPlaceOf),
    realPlaceOf,
  };
  expect(ruleVerdictOf(read("/work/granted/a"), context)).toBe("allow");
  links.set("/work/granted", "/etc");
  expect(ruleVerdictOf(read("/work/granted/passwd"), context)).toBeUndefined();
});

const bash = (command: string): CallFacts => ({
  tool: "Bash",
  ownTool: "Bash",
  paths: [],
  command,
  url: undefined,
});

test.each([
  ["doubled spacing", "git  status"],
  ["a quoted word", '"git" status'],
  ["sudo with an option", "sudo -E git status"],
])("a Bash deny catches %s", (_name, command) => {
  expect(verdict({ allow: ["Bash"], deny: ["Bash(git status:*)"] }, bash(command))).toBe("deny");
});

test("a command the shell would rewrite is asked where a deny names commands, and allowed where none does", () => {
  for (const command of ["$CMD status", 'eval "git status"', "sh -c 'git status'"]) {
    expect(verdict({ allow: ["Bash"], deny: ["Bash(git status:*)"] }, bash(command))).toBe("ask");
    expect(verdict({ allow: ["Bash"], deny: ["WebFetch"] }, bash(command))).toBe("allow");
  }
  expect(verdict({ allow: ["Bash"], ask: ["Bash(rm:*)"] }, { ...bash(""), command: undefined })).toBe("ask");
});

test("without a way to read real places, no path or folder is proven", () => {
  const scope = scopeOf({ allow: ["Read(//work/**)"] });
  const context = { scope, mode: "default", cwd: CWD };
  const realPlaceOf = placeTable(new Map());
  const unread = { ...context, folders: folderPlacesOf([CWD], undefined), realPlaceOf: undefined };
  expect(ruleVerdictOf(read("/work/proj/a"), unread)).toBeUndefined();
  const known = { ...context, folders: folderPlacesOf([CWD], realPlaceOf), realPlaceOf };
  expect(ruleVerdictOf(read("/work/proj/a"), known)).toBe("allow");
});
