/*
 * One permission rule or folder grant in Claude Code's syntax, as `acp-permission-scope.policy.ts` reads a write's
 * lists: what it names, or that it cannot be read.
 */

const READ_FAMILY: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS"]);
const EDIT_FAMILY: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PATH_TOOLS: ReadonlySet<string> = new Set([...READ_FAMILY, ...EDIT_FAMILY]);

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/u;
/** The name a rule starts with, whatever follows it. */
const LEADING_NAME = /^[A-Za-z][A-Za-z0-9_-]*/u;
/** The server an MCP rule names, whatever its tool. */
const LEADING_SERVER = /^mcp__[A-Za-z0-9_-]+?__/u;
const MCP_RULE = /^mcp__(?<server>[A-Za-z0-9_-]+?)(?:__(?<tool>[A-Za-z0-9_-]+|\*))?$/u;
const DOMAIN = /^(?<wildcard>\*\.)?(?<host>[a-z0-9-]+(?:\.[a-z0-9-]+)*)$/u;
/** Any control character, C0, DEL or C1: none belongs in a path a rule or a grant names. */
const CONTROL_CHARACTER = /\p{Cc}/u;
const UNSUPPORTED_GLOB = /[[\]{}\\]/u;
const PREFIX_MARK = ":*";
const DOMAIN_MARK = "domain:";
const HOME_PREFIX = "~/";
const ABSOLUTE_PREFIX = "//";
const WORK_FOLDER_PREFIX = "./";
const PARENT_PART = /(?:^|\/)\.\.(?:\/|$)/u;
/** The tool of a rule that is about every call. */
const EVERY_TOOL = "*";

/** What a rule's parentheses name. */
type Specifier =
  | { readonly kind: "command"; readonly text: string; readonly isPrefix: boolean }
  /** With `isInWorkFolder` the pattern starts at the folder the session works in when the call is made. */
  | { readonly kind: "path"; readonly pattern: string; readonly isInWorkFolder: boolean }
  | { readonly kind: "domain"; readonly host: string; readonly isWildcard: boolean };

interface PermissionRule {
  /** The rule as Desktop wrote it. */
  readonly text: string;
  /** The tool name, `mcp__<server>` for a whole server, or `EVERY_TOOL`. */
  readonly tool: string;
  /** The server a whole-server MCP rule names. */
  readonly mcpServer: string | undefined;
  readonly specifier: Specifier | undefined;
}

/** The path's `.` and `..` resolved and its repeated slashes taken out; it must be absolute. */
function normalPathOf(path: string): string {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") {
      parts.pop();
    } else if (part !== "." && part.length > 0) {
      parts.push(part);
    }
  }
  return `/${parts.join("/")}`;
}

/** The folder a person names from where they work: a relative one is within `cwd`. */
function folderFrom(cwd: string, folder: string): string {
  if (folder.startsWith("/")) {
    return normalPathOf(folder);
  }
  return normalPathOf(`${cwd}/${folder}`);
}

/** An absolute path from a rule's or a grant's own spelling: `//abs`, `~/in-home` or, for a grant, `/abs`. */
function absoluteOf(
  text: string,
  options: { readonly home: string | undefined; readonly isGrant: boolean },
): string | undefined {
  if (CONTROL_CHARACTER.test(text)) {
    return undefined;
  }
  if (text.startsWith(HOME_PREFIX)) {
    if (options.home === undefined || !options.home.startsWith("/")) {
      return undefined;
    }
    return normalPathOf(`${options.home}/${text.slice(HOME_PREFIX.length)}`);
  }
  if (text.startsWith(ABSOLUTE_PREFIX)) {
    return normalPathOf(text.slice(1));
  }
  if (options.isGrant && text.startsWith("/")) {
    return normalPathOf(text);
  }
  return undefined;
}

function commandSpecifierOf(text: string): Specifier | undefined {
  if (text.endsWith(PREFIX_MARK)) {
    const prefix = text.slice(0, -PREFIX_MARK.length).trim();
    if (prefix.length === 0 || prefix.includes("*")) {
      return undefined;
    }
    return { kind: "command", text: prefix, isPrefix: true };
  }
  if (text.includes("*") || text.trim().length === 0) {
    return undefined;
  }
  return { kind: "command", text: text.trim(), isPrefix: false };
}

function domainSpecifierOf(text: string): Specifier | undefined {
  if (!text.startsWith(DOMAIN_MARK)) {
    return undefined;
  }
  const groups = DOMAIN.exec(text.slice(DOMAIN_MARK.length).toLowerCase())?.groups;
  if (groups?.host === undefined) {
    return undefined;
  }
  return { kind: "domain", host: groups.host, isWildcard: groups.wildcard !== undefined };
}

function specifierOf(tool: string, text: string, home: string | undefined): Specifier | undefined {
  if (tool === "Bash") {
    return commandSpecifierOf(text);
  }
  if (tool === "WebFetch") {
    return domainSpecifierOf(text);
  }
  if (PATH_TOOLS.has(tool) && !UNSUPPORTED_GLOB.test(text)) {
    return pathSpecifierOf(text, home);
  }
  return undefined;
}

function pathSpecifierOf(text: string, home: string | undefined): Specifier | undefined {
  if (text.startsWith(WORK_FOLDER_PREFIX) && !(CONTROL_CHARACTER.test(text) || PARENT_PART.test(text))) {
    let pattern = normalPathOf(text);
    if (pattern === "/") {
      pattern = "/**";
    }
    return { kind: "path", pattern, isInWorkFolder: true };
  }
  const pattern = absoluteOf(text, { home, isGrant: false });
  if (pattern === undefined) {
    return undefined;
  }
  return { kind: "path", pattern, isInWorkFolder: false };
}

function wholeToolOf(text: string, tool: string): PermissionRule {
  return { text, tool, mcpServer: undefined, specifier: undefined };
}

/** One rule in Claude Code's syntax, or undefined when this cannot honor it as written. */
function ruleOf(text: unknown, home: string | undefined): PermissionRule | undefined {
  if (typeof text !== "string") {
    return undefined;
  }
  const mcp = MCP_RULE.exec(text)?.groups;
  if (mcp?.server !== undefined) {
    if (mcp.tool === undefined || mcp.tool === "*") {
      return { text, tool: `mcp__${mcp.server}`, mcpServer: mcp.server, specifier: undefined };
    }
    return wholeToolOf(text, text);
  }
  const open = text.indexOf("(");
  if (open < 0) {
    if (!TOOL_NAME.test(text)) {
      return undefined;
    }
    return wholeToolOf(text, text);
  }
  const tool = text.slice(0, open);
  if (!(TOOL_NAME.test(tool) && text.endsWith(")"))) {
    return undefined;
  }
  const inside = text.slice(open + 1, -1);
  if (inside === "*") {
    return wholeToolOf(text, tool);
  }
  const specifier = specifierOf(tool, inside, home);
  if (specifier === undefined) {
    return undefined;
  }
  return { text, tool, mcpServer: undefined, specifier };
}

function folderOf(entry: unknown, home: string | undefined): string | undefined {
  if (typeof entry !== "string") {
    return undefined;
  }
  return absoluteOf(entry, { home, isGrant: true });
}

/** The rule that asks of all a `deny` or an `ask` which cannot be read may be about. */
function askInsteadOf(entry: unknown, home: string | undefined): PermissionRule {
  let named: string | undefined;
  if (typeof entry === "string") {
    const name = LEADING_NAME.exec(entry)?.[0];
    const server = LEADING_SERVER.exec(entry)?.[0];
    if (name !== undefined && entry[name.length] === "(") {
      named = name;
    } else if (server !== undefined) {
      named = `${server}*`;
    }
  }
  return ruleOf(named, home) ?? wholeToolOf(EVERY_TOOL, EVERY_TOOL);
}

export type { PermissionRule, Specifier };
export {
  askInsteadOf,
  CONTROL_CHARACTER,
  EDIT_FAMILY,
  EVERY_TOOL,
  folderFrom,
  folderOf,
  normalPathOf,
  READ_FAMILY,
  ruleOf,
};
