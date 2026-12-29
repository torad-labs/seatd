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
  return ruleVerdictOf(facts, { scope, mode, cwd: CWD, workPlaces: [CWD], folders, realPlaceOf });
}

test("only agy's own tool can justify an allow; either name can trigger a restriction", () => {
  for (const [kind, ownTool, deny] of [
    ["other", undefined, "Read"],
    ["edit", "Edit", "Edit"],
  ] as const) {
    const facts = callFactsOf("Read", {
      toolCallId: "t",
      kind,
      title: "Read",
      rawInput: { path: "/work/proj/a" },
    });
    expect(facts.ownTool, kind).toBe(ownTool);
    expect(verdict({ allow: ["Read"] }, facts), kind).toBeUndefined();
    expect(verdict({ allow: ["Read", "Edit"] }, facts), kind).toBeUndefined();
    expect(verdict({}, facts, "plan"), kind).toBeUndefined();
    expect(verdict({ deny: [deny] }, facts), kind).toBe("deny");
    expect(verdict({ ask: ["Read"] }, facts), kind).toBe("ask");
  }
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
  mcpServer: undefined,
  paths: [path],
  command: undefined,
  url: undefined,
});

test("a globstar matches zero or more directories only when it occupies a whole path segment", () => {
  for (const [name, permissions, path, expected] of [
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
    [
      "** inside a part is one part's *",
      { allow: ["Read(//data/logs**/n.txt)"] },
      "/data/logs-old/n.txt",
      "allow",
    ],
    [
      "** inside a part keeps its slash",
      { allow: ["Read(//data/logs**/n.txt)"] },
      "/data/logsn.txt",
      undefined,
    ],
    [
      "** inside a part does not cross a slash",
      { allow: ["Read(//data/logs**/n.txt)"] },
      "/data/logs/a/n.txt",
      undefined,
    ],
    [
      "a deny's ** inside a part keeps its slash",
      { deny: ["Read(//work/proj/logs**/n.txt)"] },
      "/work/proj/logsn.txt",
      "allow",
    ],
  ] as const) {
    expect(verdict(permissions, read(path)), name).toBe(expected);
  }
});

test("a granted folder is bound when the rules are accepted: a link retargeted later grants nothing", () => {
  const links = new Map([["/work/granted", "/work/granted-real"]]);
  const realPlaceOf = placeTable(links);
  const scope = scopeOf({ additionalDirectories: ["/work/granted"] });
  const context = {
    scope,
    mode: "default",
    cwd: CWD,
    workPlaces: [CWD],
    folders: folderPlacesOf([CWD, ...scope.folders], realPlaceOf),
    realPlaceOf,
  };
  expect(ruleVerdictOf(read("/work/granted/a"), context)).toBe("allow");
  links.set("/work/granted", "/etc");
  expect(ruleVerdictOf(read("/work/granted/passwd"), context)).toBeUndefined();
});

const bash = (command: string): CallFacts => ({
  ...read(""),
  tool: "Bash",
  ownTool: "Bash",
  paths: [],
  command,
});

test("a Bash allow cannot override a matching deny or unprovable command under a command rule", () => {
  for (const [command, expected] of [
    ["git  status", "deny"],
    ['"git" status', "deny"],
    ["sudo -E git status", "deny"],
    ["$CMD status", "ask"],
    ['eval "git status"', "ask"],
    ["sh -c 'git status'", "deny"],
    ["if true; then git status; fi", "deny"],
    ["bash --norc -c 'ls'", "ask"],
  ] as const) {
    const facts = bash(command);
    expect(verdict({ allow: ["Bash"], deny: ["Bash(git status:*)"] }, facts), command).toBe(expected);
    expect(verdict({ allow: ["Bash"], deny: ["WebFetch"] }, facts), command).toBe("allow");
  }
  expect(verdict({ allow: ["Bash"], ask: ["Bash(rm:*)"] }, { ...bash(""), command: undefined })).toBe("ask");
});

test("without a way to read real places, no path or folder is proven", () => {
  const scope = scopeOf({ allow: ["Read(//work/**)"] });
  const context = { scope, mode: "default", cwd: CWD, workPlaces: [CWD] };
  const realPlaceOf = placeTable(new Map());
  const unread = { ...context, folders: folderPlacesOf([CWD], undefined), realPlaceOf: undefined };
  expect(ruleVerdictOf(read("/work/proj/a"), unread)).toBeUndefined();
  const known = { ...context, folders: folderPlacesOf([CWD], realPlaceOf), realPlaceOf };
  expect(ruleVerdictOf(read("/work/proj/a"), known)).toBe("allow");
});

test("an MCP rule allows only a matching tool with an unambiguous server identity", () => {
  for (const [rule, tool, mcpServer, expected] of [
    ["mcp__files__*", "mcp__files__read", "files", "allow"],
    ["mcp__files__read", "mcp__files__read", "files", "allow"],
    ["mcp__files__read", "mcp__files__write", "files", undefined],
    ["mcp__files", "mcp__filesystem__read", "filesystem", undefined],
    // A trailing underscore on the server is indistinguishable from one on the tool.
    ["mcp__files", "mcp__files___read", "files_", undefined],
    ["mcp__files_", "mcp__files___read", "files_", undefined],
    ["mcp__files___read", "mcp__files___read", "files_", undefined],
    ["mcp__files___read", "mcp__files___read", "files", undefined],
    ["mcp__a__b__read", "mcp__a__b__read", "a__b", undefined],
    ["mcp__files", "mcp__files__read", undefined, undefined],
  ] as const) {
    const facts = { ...read(""), paths: [], ownTool: tool, tool, mcpServer };
    expect(verdict({ allow: [rule] }, facts), JSON.stringify({ rule, tool, mcpServer })).toBe(expected);
  }
});

test("the same MCP server rule allows only a proven call but denies any plausible spelling", () => {
  const relayed = wireObject([
    ["ServerName", "files"],
    ["ToolName", "read"],
  ]);
  const call = (name: string): CallFacts =>
    callFactsOf("mcp__files__read", { toolCallId: "t", name, rawInput: relayed }, "files");
  for (const [label, facts, allowed] of [
    ["relayed", call("call_mcp_tool"), "allow"],
    ["shell", call("run_command"), undefined],
    ["extra separator", { ...read(""), tool: "mcp__files__x__y", ownTool: undefined }, undefined],
    [
      "trailing underscore",
      { ...read(""), tool: "mcp__files___read", ownTool: undefined, mcpServer: "files_" },
      undefined,
    ],
  ] as const) {
    expect(verdict({ allow: ["mcp__files"] }, facts), label).toBe(allowed);
    expect(verdict({ deny: ["mcp__files"] }, facts), label).toBe("deny");
  }
});
