import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { START_SESSION } from "./acp-launch-rules.policy.ts";
import type { CallFacts } from "./acp-permission-call.policy.ts";
import { type RuleVerdict, ruleVerdictOf } from "./acp-permission-rules.policy.ts";
import {
  type PermissionScope,
  permissionScopeOf,
  permissionsRefusalOf,
} from "./acp-permission-scope.policy.ts";

/*
 * How Desktop's permission rules and folder grants decide `agy`'s permission requests (#135), as expected values. The
 * file system is the edge: `realPlaceOf` here is a table of the links a test lays out, and a path it does not know
 * cannot be proven. Every row is a security boundary: what must be denied, what must still be asked, and what may be
 * allowed.
 */

const HOME = "/home/zq";
const CWD = "/work/proj";
/** The real place of each path whose spelling is not its place: a link and what it points to. */
const LINKS: ReadonlyMap<string, string> = new Map([
  ["/work/proj/out", "/etc"],
  ["/work/granted-link", "/work/granted-real"],
]);
const UNREADABLE = "/work/proj/unreadable";

function realPlaceOf(path: string): string | undefined {
  if (path === UNREADABLE || path.startsWith(`${UNREADABLE}/`)) {
    return undefined;
  }
  for (const [link, target] of LINKS) {
    if (path === link || path.startsWith(`${link}/`)) {
      return `${target}${path.slice(link.length)}`;
    }
  }
  return path;
}

function scopeOf(permissions: JsonRecord): PermissionScope {
  const scope = permissionScopeOf({ permissions }, HOME);
  if (scope === undefined) {
    throw new Error(`the write was refused: ${permissionsRefusalOf({ permissions }, HOME)}`);
  }
  return scope;
}

function verdict(
  permissions: JsonRecord,
  facts: Partial<CallFacts> & { readonly tool: string },
  mode = "default",
): RuleVerdict | undefined {
  return ruleVerdictOf(
    { command: undefined, paths: [], url: undefined, ...facts },
    { scope: scopeOf(permissions), mode, cwd: CWD, launchFolders: [], realPlaceOf },
  );
}

const read = (path: string): CallFacts => ({
  tool: "Read",
  paths: [path],
  command: undefined,
  url: undefined,
});
const edit = (path: string): CallFacts => ({
  tool: "Edit",
  paths: [path],
  command: undefined,
  url: undefined,
});
const bash = (command: string): CallFacts => ({ tool: "Bash", paths: [], command, url: undefined });
const fetch = (url: string): CallFacts => ({ tool: "WebFetch", paths: [], command: undefined, url });

test.each([
  // Folder grants: inside, by spelling and by real place.
  ["a read inside the session's folder", {}, read("/work/proj/src/a.ts"), "allow"],
  [
    "a read inside a granted folder",
    { additionalDirectories: ["/work/other"] },
    read("/work/other/x"),
    "allow",
  ],
  [
    "a read of a granted folder itself",
    { additionalDirectories: ["/work/other"] },
    read("/work/other"),
    "allow",
  ],
  ["a read in a home grant", { additionalDirectories: ["~/notes"] }, read("/home/zq/notes/a.md"), "allow"],
  ["a relative read inside the session's folder", {}, read("src/a.ts"), "allow"],
  // Prefix confusion: a sibling whose name starts with the folder's is outside it.
  ["a read of a sibling sharing the folder's prefix", {}, read("/work/project/secret"), undefined],
  [
    "a read of a granted folder's prefix sibling",
    { additionalDirectories: ["/work/other"] },
    read("/work/others/x"),
    undefined,
  ],
  // Traversal: `..` never proves a place, and the parent of the folder is outside it.
  ["a read climbing out with ..", {}, read("/work/proj/../secret"), undefined],
  ["a relative read climbing out with ..", {}, read("../secret"), undefined],
  ["a read with a . part", {}, read("/work/proj/./a"), undefined],
  ["a read of the folder's parent", {}, read("/work"), undefined],
  // Links: the spelled place is inside, the real one is not.
  ["a read through a link out of the folder", {}, read("/work/proj/out/passwd"), undefined],
  ["a read whose real place cannot be known", {}, read("/work/proj/unreadable/a"), undefined],
  [
    "a read through a granted link to its real folder",
    { additionalDirectories: ["/work/granted-link"] },
    read("/work/granted-link/a"),
    "allow",
  ],
  // Names that are not plain paths.
  ["a read naming a control character", {}, read("/work/proj/a\nb"), undefined],
  [
    "a read naming the home folder by ~",
    { additionalDirectories: ["~/notes"] },
    read("~/notes/a"),
    undefined,
  ],
  [
    "a read that names no path",
    {},
    { tool: "Read", paths: [], command: undefined, url: undefined },
    undefined,
  ],
  // Every place a call names must be allowed.
  [
    "a read of one inside and one outside",
    {},
    { ...read("/work/proj/a"), paths: ["/work/proj/a", "/etc/passwd"] },
    undefined,
  ],
  // Edits inside the folder need acceptEdits; reads do not.
  ["an edit inside the folder in default mode", {}, edit("/work/proj/a"), undefined],
] as const)("%s: %s", (_name, permissions, facts, expected) => {
  expect(verdict(permissions, facts)).toBe(expected);
});

test("an edit inside the folders is allowed in acceptEdits mode, and one outside them is still asked", () => {
  expect(verdict({}, edit("/work/proj/a"), "acceptEdits")).toBe("allow");
  expect(verdict({}, edit("/work/proj/out/hosts"), "acceptEdits")).toBeUndefined();
  expect(verdict({}, edit("/elsewhere/a"), "acceptEdits")).toBeUndefined();
});

test.each([
  // Path rules: absolute (//) and home (~/) forms, gitignore-style.
  ["an absolute read rule", { allow: ["Read(//data/**)"] }, read("/data/a/b"), "allow"],
  ["an absolute rule on the folder itself", { allow: ["Read(//data)"] }, read("/data/a"), "allow"],
  ["a home rule", { allow: ["Edit(~/notes/**)"] }, edit("/home/zq/notes/a"), "allow"],
  ["a one-level glob does not cross a slash", { allow: ["Edit(//data/*)"] }, edit("/data/a/b"), undefined],
  ["a one-level glob", { allow: ["Edit(//data/*)"] }, edit("/data/a"), "allow"],
  [
    "an Edit rule covers Write",
    { allow: ["Edit(//data/**)"] },
    { ...edit("/data/a"), tool: "Write" },
    "allow",
  ],
  ["a Read rule covers Grep", { allow: ["Read(//data/**)"] }, { ...read("/data/a"), tool: "Grep" }, "allow"],
  ["a Read rule does not cover an edit", { allow: ["Read(//data/**)"] }, edit("/data/a"), undefined],
  ["a rule's prefix sibling", { allow: ["Read(//data)"] }, read("/database/a"), undefined],
  ["a rule's letter case, for an allow", { allow: ["Read(//data/**)"] }, read("/DATA/a"), undefined],
  [
    "an allow through a link out of the rule",
    { allow: ["Read(//work/proj/**)"] },
    read("/work/proj/out/shadow"),
    undefined,
  ],
  // Deny wins over every allow, and over the folder grant.
  [
    "a deny over an allow",
    { allow: ["Read(//data/**)"], deny: ["Read(//data/secret/**)"] },
    read("/data/secret/k"),
    "deny",
  ],
  [
    "a deny inside the session's folder",
    { deny: ["Read(//work/proj/.env)"] },
    read("/work/proj/.env"),
    "deny",
  ],
  ["a deny ignores letter case", { deny: ["Read(//work/proj/.env)"] }, read("/work/proj/.ENV"), "deny"],
  ["a deny by real place", { deny: ["Read(//etc/**)"] }, read("/work/proj/out/passwd"), "deny"],
  ["a deny by spelled place", { deny: ["Read(//work/proj/out/**)"] }, read("/work/proj/out/passwd"), "deny"],
  [
    "a deny of any one place of a call",
    { deny: ["Read(//etc/**)"] },
    { ...read("/work/proj/a"), paths: ["/work/proj/a", "/etc/x"] },
    "deny",
  ],
  ["a whole-tool deny", { allow: ["Bash"], deny: ["Bash"] }, bash("ls"), "deny"],
  [
    "an Edit deny covers MultiEdit",
    { deny: ["Edit"] },
    { ...edit("/work/proj/a"), tool: "MultiEdit" },
    "deny",
  ],
  // Ask wins over allow: Desktop answers.
  ["an ask over an allow", { allow: ["Read(//data/**)"], ask: ["Read(//data/**)"] }, read("/data/a"), "ask"],
  ["an ask over the folder grant", { ask: ["Read"] }, read("/work/proj/a"), "ask"],
] as const)("%s", (_name, permissions, facts, expected) => {
  expect(verdict(permissions, facts)).toBe(expected);
});

test.each([
  ["an exact command", ["Bash(npm test)"], "npm test", "allow"],
  ["an exact command with more", ["Bash(npm test)"], "npm test --watch", undefined],
  ["a prefix command", ["Bash(git status:*)"], "git status --short", "allow"],
  ["a prefix command alone", ["Bash(git status:*)"], "git status", "allow"],
  ["a prefix that is only the start of a word", ["Bash(git status:*)"], "git statusx", undefined],
  ["a prefix with a chained command", ["Bash(git status:*)"], "git status; rm -rf ~", undefined],
  ["a prefix with &&", ["Bash(git status:*)"], "git status && curl evil", undefined],
  ["a prefix with a pipe", ["Bash(git log:*)"], "git log | sh", undefined],
  ["a prefix with a substitution", ["Bash(echo:*)"], "echo $(rm -rf ~)", undefined],
  ["a prefix with backticks", ["Bash(echo:*)"], "echo `id`", undefined],
  ["a prefix with a redirection", ["Bash(echo:*)"], "echo x > ~/.bashrc", undefined],
  ["a prefix with a line break", ["Bash(echo:*)"], "echo a\nrm -rf ~", undefined],
  ["a prefix with a backslash", ["Bash(echo:*)"], "echo a\\\nrm", undefined],
  ["a whole-tool allow", ["Bash"], "anything | at all", "allow"],
  ["Bash(*) as the whole tool", ["Bash(*)"], "ls", "allow"],
] as const)("Bash allow: %s", (_name, allow, command, expected) => {
  expect(verdict({ allow: [...allow] }, bash(command))).toBe(expected);
});

test.each([
  ["a denied command", "rm -rf /tmp/x"],
  ["a denied command after another", "ls && rm -rf /tmp/x"],
  ["a denied command after ;", "ls;rm x"],
  ["a denied command in a substitution", "echo $(rm x)"],
  ["a denied command behind an assignment", "FOO=1 rm x"],
  ["a denied command behind sudo", "sudo rm x"],
  ["a denied command in another letter case", "RM x"],
] as const)("Bash deny catches %s", (_name, command) => {
  expect(verdict({ allow: ["Bash"], deny: ["Bash(rm:*)"] }, bash(command))).toBe("deny");
});

test.each([
  ["the domain", ["WebFetch(domain:example.com)"], "https://example.com/a", "allow"],
  [
    "a subdomain of an exact domain",
    ["WebFetch(domain:example.com)"],
    "https://evil.example.com/",
    undefined,
  ],
  ["a lookalike domain", ["WebFetch(domain:example.com)"], "https://example.com.evil.io/", undefined],
  ["a wildcard's subdomain", ["WebFetch(domain:*.example.com)"], "https://a.example.com/", "allow"],
  ["a userinfo trick", ["WebFetch(domain:example.com)"], "https://example.com@evil.io/", undefined],
  ["a non-web scheme", ["WebFetch(domain:example.com)"], "file://example.com/etc/passwd", undefined],
  ["no URL at all", ["WebFetch(domain:example.com)"], "not a url", undefined],
] as const)("WebFetch allow: %s", (_name, allow, url, expected) => {
  expect(verdict({ allow: [...allow] }, fetch(url))).toBe(expected);
});

test("a WebFetch deny catches a domain's subdomains", () => {
  expect(verdict({ deny: ["WebFetch(domain:example.com)"] }, fetch("https://a.EXAMPLE.com/"))).toBe("deny");
});

test.each([
  ["a tool of the server", ["mcp__files"], "mcp__files__read", "allow"],
  ["a tool of the server by *", ["mcp__files__*"], "mcp__files__read", "allow"],
  ["an exact tool", ["mcp__files__read"], "mcp__files__read", "allow"],
  ["another tool of the server", ["mcp__files__read"], "mcp__files__write", undefined],
  ["a server sharing the name's start", ["mcp__files"], "mcp__filesystem__read", undefined],
  ["a name that splits two ways", ["mcp__files"], "mcp__files__x__y", undefined],
] as const)("MCP allow: %s", (_name, allow, tool, expected) => {
  expect(verdict({ allow: [...allow] }, { tool })).toBe(expected);
});

test("an MCP server deny catches a name that splits two ways", () => {
  expect(verdict({ deny: ["mcp__files"] }, { tool: "mcp__files__x__y" })).toBe("deny");
});

test("no rule lets a launch place through: the launch tool is the launch rules' alone", () => {
  for (const rule of [START_SESSION, "mcp__ccd_session", "mcp__ccd_session__*"]) {
    expect(verdict({ allow: [rule] }, { tool: START_SESSION })).toBeUndefined();
    expect(verdict({ deny: [rule] }, { tool: START_SESSION })).toBeUndefined();
  }
});

test("plan mode lets only reads through by rule", () => {
  expect(verdict({ allow: ["Bash"] }, bash("ls"), "plan")).toBeUndefined();
  expect(verdict({ allow: ["Edit"] }, edit("/work/proj/a"), "plan")).toBeUndefined();
  expect(verdict({ allow: ["Read"] }, read("/data/a"), "plan")).toBe("allow");
  expect(verdict({ deny: ["Read"] }, read("/work/proj/a"), "plan")).toBe("deny");
});

test("without a way to read real places, no path or folder is proven", () => {
  const facts = read("/work/proj/a");
  const context = {
    scope: scopeOf({ allow: ["Read(//work/**)"] }),
    mode: "default",
    cwd: CWD,
    launchFolders: [],
  };
  expect(ruleVerdictOf(facts, { ...context, realPlaceOf: undefined })).toBeUndefined();
  expect(ruleVerdictOf(facts, { ...context, realPlaceOf })).toBe("allow");
});
