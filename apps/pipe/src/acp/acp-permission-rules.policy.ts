import { START_SESSION } from "./acp-launch-rules.policy.ts";
import type { CallFacts } from "./acp-permission-call.policy.ts";
import { commandAllows, commandCaught, isUnreadableCommand } from "./acp-permission-command.policy.ts";
import {
  CONTROL_CHARACTER,
  EDIT_FAMILY,
  normalPathOf,
  type PermissionRule,
  type PermissionScope,
  READ_FAMILY,
  type Specifier,
} from "./acp-permission-scope.policy.ts";

/*
 * How Desktop's permission rules and folder grants decide a call `agy` asks leave for (#135). The scope is read by
 * `acp-permission-scope.policy.ts`, the call by `acp-permission-call.policy.ts`.
 *
 * A call is decided deny first, then ask, then allow, as Claude Code decides one. A deny answers `agy` no without a
 * card, an ask always draws a card (never answered by a rule or a permission mode that would allow), and an allow, or
 * a read inside a granted folder, answers yes without one. Anything not proven allowed is asked of Desktop, as every
 * call was before. Proof is strict and a deny is generous:
 *
 * - a rule allows only the tool `agy` itself names the call as (`CallFacts.ownTool`): a card named from a title or a
 *   guess may be denied or asked, never allowed; a deny or an ask names either tool;
 * - a path is allowed only when the call names it, it has no control character, `~` or `.`/`..` part, and both its
 *   spelled form and its real one (symbolic links followed, `realPlaceOf`) fall inside the rule or the folder; a path
 *   is denied when either form matches, letter case ignored. A granted folder is bound to its real place when Desktop's
 *   write is accepted (`folderPlacesOf`), so a link retargeted later grants nothing new;
 * - a command is read as `acp-permission-command.policy.ts` says, and one the shell would rewrite before running is
 *   asked wherever a deny or an ask names commands;
 * - an MCP server rule allows only a tool whose name splits into that server and one tool unambiguously;
 * - a rule never decides the launch tool (`START_SESSION`): a place is always Desktop's to approve, and launch rules are
 *   their own (`acp-launch-rules.policy.ts`).
 */

const DOT_PARTS = /(?:^|\/)\.\.?(?:\/|$)/u;
const REGEX_SPECIAL = /[.+^$|()]/gu;
const TRAILING_DOT = /\.$/u;
const TRIPLE_UNDERSCORE = /_{3}/u;
/** Where `agy` (the first), Claude and git find hooks and servers to run. */
const RUN_FROM: ReadonlySet<string> = new Set([".agents", ".claude", ".git"]);
/** `mcp`, a server and a tool. */
const MCP_NAME_PARTS = 3;

interface PathContext {
  readonly cwd: string;
  /** Folders, each as spelled and as it really was when it was granted. */
  readonly folders: readonly string[];
  /** A path's real form, symbolic links followed; undefined when it cannot be known. */
  readonly realPlaceOf: ((path: string) => string | undefined) | undefined;
}

interface VerdictContext extends PathContext {
  readonly scope: PermissionScope;
  /** Desktop's permission mode. */
  readonly mode: string;
}

type RuleVerdict = "deny" | "ask" | "allow";

function isInside(path: string, folder: string): boolean {
  return folder === "/" || path === folder || path.startsWith(`${folder}/`);
}

/**
 * Whether an MCP tool's name is plainly its server's: the server `agy` named for the call, then one tool, and a name
 * no other server and tool would spell alike. `mcp__files___read` is server `files` and tool `_read` as much as server
 * `files_` and tool `read`, and a rule written as that name says neither, so no rule allows it.
 */
function isServersTool(tool: string, mcpServer: string | undefined): boolean {
  return (
    mcpServer !== undefined &&
    tool.split("__").length === MCP_NAME_PARTS &&
    !TRIPLE_UNDERSCORE.test(tool) &&
    tool.startsWith(`mcp__${mcpServer}__`) &&
    tool.length > `mcp__${mcpServer}__`.length
  );
}

/**
 * Whether `rule` names the call's tool. A deny or an ask names a server's tool by its name's start or by the server
 * `agy` named; an allow names an MCP tool only when it is the server's that `agy` named for the call.
 */
function coversServer(rule: PermissionRule, tool: string, facts: CallFacts, isAllow: boolean): boolean {
  const isSameServer = tool.startsWith("mcp__") && rule.mcpServer === facts.mcpServer;
  if (isAllow) {
    return isSameServer;
  }
  return isSameServer || (tool.startsWith(`${rule.tool}__`) && tool.length > `${rule.tool}__`.length);
}

function coversTool(rule: PermissionRule, tool: string, facts: CallFacts, isAllow: boolean): boolean {
  if (isAllow && tool.startsWith("mcp__") && !isServersTool(tool, facts.mcpServer)) {
    return false;
  }
  if (rule.mcpServer !== undefined) {
    return coversServer(rule, tool, facts, isAllow);
  }
  if (rule.tool === tool) {
    return true;
  }
  return (rule.tool === "Read" && READ_FAMILY.has(tool)) || (rule.tool === "Edit" && EDIT_FAMILY.has(tool));
}

/**
 * The source for the stars at `index` and how many characters they take. `**` is a globstar only as a whole part of
 * the path; inside a part (`logs**`) it is one `*`.
 */
function starsSourceOf(pattern: string, index: number): { readonly source: string; readonly width: number } {
  let width = 1;
  while (pattern[index + width] === "*") {
    width += 1;
  }
  const isWholePart = (index === 0 || pattern[index - 1] === "/") && width === 2;
  if (isWholePart && pattern[index + width] === "/") {
    // `**/` is any number of folders, none included: `a/**/b` names `a/b` too.
    return { source: "(?:.*/)?", width: 3 };
  }
  if (isWholePart && index + width === pattern.length) {
    return { source: ".*", width };
  }
  return { source: "[^/]*", width };
}

function globSourceOf(pattern: string): string {
  let source = "";
  let index = 0;
  while (index < pattern.length) {
    const char = pattern[index] ?? "";
    let width = 1;
    if (char === "*") {
      const stars = starsSourceOf(pattern, index);
      source += stars.source;
      ({ width } = stars);
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(REGEX_SPECIAL, "\\$&");
    }
    index += width;
  }
  return source;
}

/**
 * Whether `path` matches the pattern. A pattern with no glob names a place and everything under it. A glob names only
 * what it matches when it allows, and, gitignore-style, everything under what it matches when it denies or asks;
 * `isLoose` is that wider reading, letter case ignored too.
 */
function matchesPattern(path: string, pattern: string, isLoose: boolean): boolean {
  let flags = "u";
  if (isLoose) {
    flags = "iu";
  }
  const source = globSourceOf(pattern);
  if (new RegExp(`^${source}$`, flags).test(path)) {
    return true;
  }
  const isGlob = pattern.includes("*") || pattern.includes("?");
  return (isLoose || !isGlob) && new RegExp(`^${source}/`, flags).test(path);
}

interface PathView {
  readonly spelled: string;
  readonly real: string | undefined;
  readonly isPlain: boolean;
}

function pathViewsOf(facts: CallFacts, context: PathContext): readonly PathView[] {
  return facts.paths.map((path) => {
    // A `..` is resolved by the file system after any link before it, not by its spelling, so it proves nothing.
    const isPlain = !(CONTROL_CHARACTER.test(path) || path.startsWith("~") || DOT_PARTS.test(path));
    let spelled = normalPathOf(path);
    if (!path.startsWith("/")) {
      spelled = normalPathOf(`${context.cwd}/${path}`);
    }
    return { spelled, real: context.realPlaceOf?.(spelled), isPlain };
  });
}

/** Proven: every path is plain, its real form is known, and both forms pass. */
function everyPathProven(views: readonly PathView[], passes: (path: string) => boolean): boolean {
  const isProven = (view: PathView): boolean =>
    view.isPlain && view.real !== undefined && passes(view.spelled) && passes(view.real);
  return views.length > 0 && views.every(isProven);
}

function somePathMatches(views: readonly PathView[], passes: (path: string) => boolean): boolean {
  return views.some((view) => passes(view.spelled) || (view.real !== undefined && passes(view.real)));
}

function hostOf(url: string | undefined): string | undefined {
  if (url === undefined || !URL.canParse(url)) {
    return undefined;
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return undefined;
  }
  return parsed.hostname.toLowerCase().replace(TRAILING_DOT, "");
}

function specifierAllows(specifier: Specifier, facts: CallFacts, views: readonly PathView[]): boolean {
  if (specifier.kind === "command") {
    return commandAllows(facts.command, specifier);
  }
  if (specifier.kind === "path") {
    return everyPathProven(views, (path) => matchesPattern(path, specifier.pattern, false));
  }
  const host = hostOf(facts.url);
  return (
    host !== undefined &&
    (host === specifier.host || (specifier.isWildcard && host.endsWith(`.${specifier.host}`)))
  );
}

function specifierCatches(specifier: Specifier, facts: CallFacts, views: readonly PathView[]): boolean {
  if (specifier.kind === "command") {
    return commandCaught(facts.command, specifier);
  }
  if (specifier.kind === "path") {
    return somePathMatches(views, (path) => matchesPattern(path, specifier.pattern, true));
  }
  const host = hostOf(facts.url);
  return host !== undefined && (host === specifier.host || host.endsWith(`.${specifier.host}`));
}

function ruleCatches(rule: PermissionRule, facts: CallFacts, views: readonly PathView[]): boolean {
  return (
    [facts.tool, facts.ownTool].some((tool) => tool !== undefined && coversTool(rule, tool, facts, false)) &&
    (rule.specifier === undefined || specifierCatches(rule.specifier, facts, views))
  );
}

function ruleAllows(rule: PermissionRule, facts: CallFacts, views: readonly PathView[]): boolean {
  return (
    coversTool(rule, facts.tool, facts, true) &&
    (rule.specifier === undefined || specifierAllows(rule.specifier, facts, views))
  );
}

/**
 * The session's folders as spelled and as they really are now: Desktop's write's folders, the working directory and
 * the folders the session was started with. Bound when the write is accepted, so a link moved later moves nothing.
 */
function folderPlacesOf(
  folders: readonly string[],
  realPlaceOf: ((path: string) => string | undefined) | undefined,
): readonly string[] {
  return folders
    .filter((folder) => folder.startsWith("/"))
    .flatMap((folder) => {
      const spelled = normalPathOf(folder);
      const real = realPlaceOf?.(spelled);
      if (real === undefined) {
        return [spelled];
      }
      return [spelled, real];
    });
}

/** Whether the path lies in a folder inside `folder` whose files run commands. */
function isRunFrom(path: string, folder: string): boolean {
  const parts = path.slice(folder.length).split("/");
  return parts.some((part) => RUN_FROM.has(part.toLowerCase()));
}

/**
 * Whether the call names a path, and every one is inside the folders, both as spelled and as it really is. An edit of
 * a file that commands run from is never inside: it would run a command nobody was asked about.
 */
function isInsideFolders(facts: CallFacts, context: PathContext, kind: "read" | "edit"): boolean {
  return everyPathProven(pathViewsOf(facts, context), (path) =>
    context.folders.some((folder) => isInside(path, folder) && !(kind === "edit" && isRunFrom(path, folder))),
  );
}

/** Whether the call runs a command its text does not show while a deny or an ask names commands. */
function isUnreadableBashCall(facts: CallFacts, scope: PermissionScope): boolean {
  const namesCommands = [...scope.deny, ...scope.ask].some(
    (rule) => rule.tool === "Bash" && rule.specifier?.kind === "command",
  );
  return (
    namesCommands && (facts.tool === "Bash" || facts.ownTool === "Bash") && isUnreadableCommand(facts.command)
  );
}

/**
 * What the rules say of a call `agy` asks leave for: `deny`, `ask` or `allow`, or undefined when they say nothing and
 * the permission mode and Desktop decide as before. The launch tool is never decided here.
 */
function ruleVerdictOf(facts: CallFacts, context: VerdictContext): RuleVerdict | undefined {
  if (facts.tool === START_SESSION) {
    return undefined;
  }
  const views = pathViewsOf(facts, context);
  const { scope } = context;
  if (scope.deny.some((rule) => ruleCatches(rule, facts, views))) {
    return "deny";
  }
  if (scope.ask.some((rule) => ruleCatches(rule, facts, views)) || isUnreadableBashCall(facts, scope)) {
    return "ask";
  }
  // Only the tool `agy` names the call as is allowed. Plan mode changes nothing: only a read may be let through there.
  if (facts.ownTool !== facts.tool || (context.mode === "plan" && !READ_FAMILY.has(facts.tool))) {
    return undefined;
  }
  if (scope.allow.some((rule) => ruleAllows(rule, facts, views))) {
    return "allow";
  }
  const isRead = READ_FAMILY.has(facts.tool) && isInsideFolders(facts, context, "read");
  const isAcceptedEdit =
    context.mode === "acceptEdits" && EDIT_FAMILY.has(facts.tool) && isInsideFolders(facts, context, "edit");
  if (isRead || isAcceptedEdit) {
    return "allow";
  }
  return undefined;
}

export type { RuleVerdict, VerdictContext };
export { folderPlacesOf, isInsideFolders, ruleVerdictOf };
