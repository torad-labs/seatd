import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import type { JsonRecord } from "./acp-json.types.ts";
import { type LaunchRules, START_SESSION } from "./acp-launch-rules.policy.ts";
import {
  askInsteadOf,
  EVERY_TOOL,
  folderOf,
  type PermissionRule,
  ruleOf,
} from "./acp-permission-rule.policy.ts";
import { namesListOf } from "./acp-refusal-names.policy.ts";

/*
 * Desktop's permission rules and folder grants, read from one `apply_flag_settings` write (#135). Desktop sends them as
 * one `permissions` object: `allow`, `deny` and `ask` rules in Claude Code's rule syntax, and `additionalDirectories`,
 * the folders the session may work in besides its own. Desktop keeps the object it last sent (`flagPermissionsSent`)
 * and leaves an empty list out of it, so each write is the whole scope: it replaces the one before, and a kind it leaves
 * out holds nothing.
 *
 * A rule or a folder this cannot read (a path whose root is not said, a bracket glob, a specifier on a tool it cannot
 * read one from) never widens what the write grants, and never costs it the rules beside it. An `allow` or a folder is
 * left out: a call nothing allows is asked. A `deny` or an `ask` becomes an `ask` of every call of its tool, or of every
 * call when not even its tool can be read. Each is reported (`leftOut`), so the person is told of it by name.
 *
 * A write that is no object, or that has a kind other than the four, is refused, naming kinds and keys, never a rule or
 * a folder (`acp-refusal-names.policy.ts`): such a kind may forbid what the rules beside it allow. How a scope decides a
 * call is `acp-permission-rules.policy.ts`.
 */

const PERMISSIONS = "permissions";
const RULE_KINDS = ["allow", "deny", "ask"] as const;
const FOLDERS_KIND = "additionalDirectories";
type RuleKind = (typeof RULE_KINDS)[number];
const RULE_KIND_NAMES: ReadonlySet<string> = new Set(RULE_KINDS);

interface PermissionScope {
  readonly allow: readonly PermissionRule[];
  readonly deny: readonly PermissionRule[];
  readonly ask: readonly PermissionRule[];
  /** Absolute, lexically normal folders Desktop granted. */
  readonly folders: readonly string[];
}

/** A rule or a folder of a write that was not applied as written. */
interface LeftOutRule {
  /** The kind of the write it was under. */
  readonly kind: string;
  /** As Desktop wrote it. */
  readonly text: string;
  /** What every call of is asked instead; none for a grant, which is only left out. */
  readonly askedInstead: string | undefined;
}

/** What a settings write says of permissions: the scope it sets, or why it sets none, never naming a rule. */
type PermissionsRead =
  | { readonly kind: "scope"; readonly scope: PermissionScope; readonly leftOut: readonly LeftOutRule[] }
  | { readonly kind: "refused"; readonly reason: string };

function isRuleKind(kind: string): kind is RuleKind {
  return RULE_KIND_NAMES.has(kind);
}

function writtenOf(entry: unknown): string {
  if (typeof entry === "string") {
    return entry;
  }
  return JSON.stringify(entry);
}

/** The entries of one kind of a write as they are read into a scope, and those that could not be. */
class ScopeReader {
  readonly lists: Record<RuleKind, PermissionRule[]> = { allow: [], deny: [], ask: [] };
  readonly folders: string[] = [];
  readonly leftOut: LeftOutRule[] = [];
  private readonly home: string | undefined;

  constructor(home: string | undefined) {
    this.home = home;
  }

  take(kind: RuleKind | typeof FOLDERS_KIND, list: unknown): void {
    if (!Array.isArray(list)) {
      this.leaveOut(kind, list);
      return;
    }
    for (const entry of list) {
      if (!this.reads(kind, entry)) {
        this.leaveOut(kind, entry);
      }
    }
  }

  private reads(kind: RuleKind | typeof FOLDERS_KIND, entry: unknown): boolean {
    if (kind === FOLDERS_KIND) {
      const folder = folderOf(entry, this.home);
      if (folder === undefined) {
        return false;
      }
      this.folders.push(folder);
      return true;
    }
    const rule = ruleOf(entry, this.home);
    if (rule === undefined) {
      return false;
    }
    this.lists[kind].push(rule);
    return true;
  }

  private leaveOut(kind: RuleKind | typeof FOLDERS_KIND, entry: unknown): void {
    let askedInstead: string | undefined;
    if (kind === "deny" || kind === "ask") {
      const instead = askInsteadOf(entry, this.home);
      this.lists.ask.push(instead);
      askedInstead = instead.text;
    }
    this.leftOut.push({ kind, text: writtenOf(entry), askedInstead });
  }
}

/** What a write's `permissions` sets, its other keys not looked at; and what of it is not applied as written. */
function permissionsReadOf(settings: unknown, home: string | undefined): PermissionsRead {
  let permissions: JsonRecord | undefined;
  if (isJsonRecord(settings)) {
    permissions = recordField(settings, PERMISSIONS);
  }
  if (permissions === undefined) {
    return { kind: "refused", reason: `${PERMISSIONS} was not an object.` };
  }
  const reader = new ScopeReader(home);
  const refusedKinds: string[] = [];
  for (const [kind, list] of Object.entries(permissions)) {
    if (isRuleKind(kind) || kind === FOLDERS_KIND) {
      reader.take(kind, list);
    } else {
      refusedKinds.push(kind);
    }
  }
  if (refusedKinds.length > 0) {
    return { kind: "refused", reason: `Permission kinds refused: ${namesListOf(refusedKinds)}.` };
  }
  return { kind: "scope", scope: { ...reader.lists, folders: reader.folders }, leftOut: reader.leftOut };
}

/** The scope a `permissions` write sets, or undefined when the write is refused. */
function permissionScopeOf(settings: unknown, home: string | undefined): PermissionScope | undefined {
  const read = permissionsReadOf(settings, home);
  if (read.kind === "refused") {
    return undefined;
  }
  return read.scope;
}

/** What the person is told of the rules and folders of their write that are not applied as they wrote them. */
function leftOutNoticeOf(leftOut: readonly LeftOutRule[]): string {
  const told = leftOut.map(({ kind, text, askedInstead }) => {
    if (askedInstead === undefined) {
      return `${kind} ${text}: left out, so you are asked about what it would allow`;
    }
    if (askedInstead === EVERY_TOOL) {
      return `${kind} ${text}: you are asked about every call instead`;
    }
    return `${kind} ${text}: you are asked about every ${askedInstead} call instead`;
  });
  return `These permission rules cannot be read as they are written:\n${told.join("\n")}`;
}

function isLaunchRule(rule: PermissionRule): boolean {
  return (
    rule.tool === START_SESSION ||
    rule.tool === EVERY_TOOL ||
    (rule.mcpServer !== undefined && START_SESSION.startsWith(`${rule.tool}__`))
  );
}

/** The launch rules a scope holds: whether the launch tool is asked and whether it is denied. */
function launchRulesOf(scope: PermissionScope): LaunchRules {
  return { shouldAsk: scope.ask.some(isLaunchRule), isDenied: scope.deny.some(isLaunchRule) };
}

export type { LeftOutRule, PermissionScope, PermissionsRead };
export { launchRulesOf, leftOutNoticeOf, permissionScopeOf, permissionsReadOf, RULE_KIND_NAMES, RULE_KINDS };
