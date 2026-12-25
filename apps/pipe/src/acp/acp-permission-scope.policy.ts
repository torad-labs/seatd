import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import { type LaunchRules, START_SESSION } from "./acp-launch-rules.policy.ts";
import { NOTHING_APPLIED, namesListOf, PERMISSIONS_REFUSAL } from "./acp-refusal-names.policy.ts";

/*
 * Desktop's permission rules and folder grants, read from one `apply_flag_settings` write (#135). Desktop sends them as
 * one `permissions` object: `allow`, `deny` and `ask` rules in Claude Code's rule syntax, and `additionalDirectories`,
 * the folders the session may work in besides its own. Desktop keeps the object it last sent (`flagPermissionsSent`)
 * and leaves an empty list out of it, so each write is the whole scope: it replaces the one before, and a kind it leaves
 * out holds nothing.
 *
 * A write this cannot honor whole is refused whole, naming kinds and keys, never a rule or a folder
 * (`acp-refusal-names.policy.ts`): a rule form it does not understand (a relative path, a bracket glob, a specifier on
 * a tool it cannot read one from), a kind other than the four, or another key beside `permissions`. How a scope decides
 * a call is `acp-permission-rules.policy.ts`.
 */

const PERMISSIONS = "permissions";
const RULE_KINDS = ["allow", "deny", "ask"] as const;
const FOLDERS_KIND = "additionalDirectories";
type RuleKind = (typeof RULE_KINDS)[number];
const RULE_KIND_NAMES: ReadonlySet<string> = new Set(RULE_KINDS);

const READ_FAMILY: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS"]);
const EDIT_FAMILY: ReadonlySet<string> = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PATH_TOOLS: ReadonlySet<string> = new Set([...READ_FAMILY, ...EDIT_FAMILY]);

const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const MCP_RULE = /^mcp__(?<server>[A-Za-z0-9_-]+?)(?:__(?<tool>[A-Za-z0-9_-]+|\*))?$/u;
const DOMAIN = /^(?<wildcard>\*\.)?(?<host>[a-z0-9-]+(?:\.[a-z0-9-]+)*)$/u;
/** Any control character, C0, DEL or C1: none belongs in a path a rule or a grant names. */
const CONTROL_CHARACTER = /\p{Cc}/u;
const UNSUPPORTED_GLOB = /[[\]{}\\]/u;
const PREFIX_MARK = ":*";
const DOMAIN_MARK = "domain:";
const HOME_PREFIX = "~/";
const ABSOLUTE_PREFIX = "//";

/** What a rule's parentheses name. */
type Specifier =
  | { readonly kind: "command"; readonly text: string; readonly isPrefix: boolean }
  | { readonly kind: "path"; readonly pattern: string }
  | { readonly kind: "domain"; readonly host: string; readonly isWildcard: boolean };

interface PermissionRule {
  /** The rule as Desktop wrote it. */
  readonly text: string;
  /** The tool name, or `mcp__<server>` for a whole server. */
  readonly tool: string;
  /** The server a whole-server MCP rule names. */
  readonly mcpServer: string | undefined;
  readonly specifier: Specifier | undefined;
}

interface PermissionScope {
  readonly allow: readonly PermissionRule[];
  readonly deny: readonly PermissionRule[];
  readonly ask: readonly PermissionRule[];
  /** Absolute, lexically normal folders Desktop granted. */
  readonly folders: readonly string[];
}

interface RefusalParts {
  notObject: "settings" | "permissions" | undefined;
  otherKeys: string[];
  refusedKinds: string[];
  unreadKinds: string[];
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
    const pattern = absoluteOf(text, { home, isGrant: false });
    if (pattern !== undefined) {
      return { kind: "path", pattern };
    }
  }
  return undefined;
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

function isRuleKind(kind: string): kind is RuleKind {
  return RULE_KIND_NAMES.has(kind);
}

/** Every entry of `list` read into `into`, or `kind` named as not understood when any entry is not. */
function readKind<T>(
  kind: string,
  list: unknown,
  read: (entry: unknown) => T | undefined,
  into: { readonly taken: T[]; readonly refusal: RefusalParts },
): void {
  if (!Array.isArray(list)) {
    into.refusal.unreadKinds.push(kind);
    return;
  }
  const taken: T[] = [];
  for (const entry of list) {
    const value = read(entry);
    if (value === undefined) {
      into.refusal.unreadKinds.push(kind);
      return;
    }
    taken.push(value);
  }
  into.taken.push(...taken);
}

function inspect(
  settings: unknown,
  home: string | undefined,
): { readonly scope: PermissionScope | undefined; readonly refusal: RefusalParts } {
  const refusal: RefusalParts = { notObject: undefined, otherKeys: [], refusedKinds: [], unreadKinds: [] };
  if (!isJsonRecord(settings)) {
    refusal.notObject = "settings";
    return { scope: undefined, refusal };
  }
  refusal.otherKeys = Object.keys(settings).filter((key) => key !== PERMISSIONS);
  const permissions = recordField(settings, PERMISSIONS);
  if (permissions === undefined) {
    refusal.notObject = "permissions";
    return { scope: undefined, refusal };
  }
  const lists: Record<RuleKind, PermissionRule[]> = { allow: [], deny: [], ask: [] };
  const folders: string[] = [];
  for (const [kind, list] of Object.entries(permissions)) {
    if (isRuleKind(kind)) {
      readKind(kind, list, (entry) => ruleOf(entry, home), { taken: lists[kind], refusal });
    } else if (kind === FOLDERS_KIND) {
      readKind(kind, list, (entry) => folderOf(entry, home), { taken: folders, refusal });
    } else {
      refusal.refusedKinds.push(kind);
    }
  }
  if (refusal.otherKeys.length + refusal.refusedKinds.length + refusal.unreadKinds.length > 0) {
    return { scope: undefined, refusal };
  }
  return { scope: { ...lists, folders }, refusal };
}

/** The scope a `permissions` write sets, or undefined when the write is refused (`permissionsRefusalOf`). */
function permissionScopeOf(settings: unknown, home: string | undefined): PermissionScope | undefined {
  return inspect(settings, home).scope;
}

/** Why a `permissions` write is refused: its kinds and keys by name, never a rule or a folder. */
function permissionsRefusalOf(settings: unknown, home: string | undefined): string {
  const { refusal } = inspect(settings, home);
  const parts = [PERMISSIONS_REFUSAL, `${NOTHING_APPLIED}.`];
  if (refusal.notObject === "settings") {
    parts.push("The write's settings were not an object.");
  }
  if (refusal.notObject === "permissions") {
    parts.push(`${PERMISSIONS} was not an object.`);
  }
  if (refusal.refusedKinds.length > 0) {
    parts.push(`Permission kinds refused: ${namesListOf(refusal.refusedKinds)}.`);
  }
  if (refusal.unreadKinds.length > 0) {
    parts.push(
      `Rules or folders not understood inside an accepted kind: ${namesListOf(refusal.unreadKinds)}; only ` +
        "absolute (//) or home (~/) paths, command prefixes (:*), domain: and whole tools are honored.",
    );
  }
  if (refusal.otherKeys.length > 0) {
    parts.push(`Other settings keys in the write, none applied: ${namesListOf(refusal.otherKeys)}.`);
  }
  return parts.join(" ");
}

function isLaunchRule(rule: PermissionRule): boolean {
  return (
    rule.tool === START_SESSION ||
    (rule.mcpServer !== undefined && START_SESSION.startsWith(`${rule.tool}__`))
  );
}

/** The launch rules a scope holds: whether the launch tool is asked and whether it is denied. */
function launchRulesOf(scope: PermissionScope): LaunchRules {
  return { shouldAsk: scope.ask.some(isLaunchRule), isDenied: scope.deny.some(isLaunchRule) };
}

export type { PermissionRule, PermissionScope, Specifier };
export {
  CONTROL_CHARACTER,
  EDIT_FAMILY,
  launchRulesOf,
  normalPathOf,
  permissionScopeOf,
  permissionsRefusalOf,
  READ_FAMILY,
  RULE_KIND_NAMES,
  RULE_KINDS,
};
