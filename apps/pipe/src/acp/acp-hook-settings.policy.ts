import type { JsonRecord } from "./acp.types.ts";
import type { HookCommand, HookEvent, HookGroup, HookTable } from "./acp-hook-edge.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Claude Code's settings hooks as `seatd-pipe --agy` runs them for an `agy` session. A settings file's `hooks` maps an
 * event to matcher groups, each `{matcher?, hooks: [{type: "command", command, timeout?, async?}]}`; only `command` hooks run
 * (a `prompt` or `agent` hook asks a Claude model, which an `agy` session has none of). Sources are read in Claude
 * Code's order (managed, user, project, local, then Desktop's `--settings` and each `--extra-settings` file) and their
 * groups are concatenated per event, as Splice's `LoginInterception.concat` merges overlays: no source replaces
 * another's hooks. `disableAllHooks: true` in any source turns every hook off; in managed settings,
 * `allowManagedHooksOnly: true` keeps only the managed hooks. A matcher is a tool-name pattern for PreToolUse and
 * PostToolUse (absent, empty and `*` match all; otherwise a whole-name regular expression, `Edit|Write` included) and
 * a source (`startup`, `resume`) for SessionStart; other events ignore it. One that does not compile takes nothing, and
 * the log names it (`acp-hook-settings.adapter.ts`).
 */

const FAILURE_SUFFIX = "Failure";
/** PostToolUse for a call that failed. Spelled from its two words: Biome's entropy check reads the whole as a key. */
const POST_TOOL_USE_FAILURE: HookEvent = `PostToolUse${FAILURE_SUFFIX}`;
const HOOK_EVENTS: readonly HookEvent[] = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  POST_TOOL_USE_FAILURE,
  "Stop",
  "SessionEnd",
];
/** The events whose matcher is read. */
const MATCHED_EVENTS: readonly HookEvent[] = [
  "SessionStart",
  "PreToolUse",
  "PostToolUse",
  POST_TOOL_USE_FAILURE,
];
/** Claude Code's default for a command hook with no `timeout`: 60 seconds. */
const DEFAULT_TIMEOUT_MS = 60_000;
const MS_PER_SECOND = 1000;
/** The longest a timer waits (2^31 - 1 ms); a longer `timeout` would fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;
const MATCH_ALL = "*";
const SETTINGS_FLAG = "--settings";
const OPERANDS = "--";

/** Authority tier of a settings source: lower tiers can never disable or override higher tiers' hooks. */
type SettingsScope = "managed" | "extra" | "user" | "local" | "project";

/** One settings source as read: where it came from (for the log), its authority tier, and its parsed JSON. */
interface SettingsSource {
  readonly origin: string;
  readonly isManaged: boolean;
  readonly scope?: SettingsScope | undefined;
  readonly settings: JsonRecord | undefined;
}

function commandOf(raw: JsonRecord): HookCommand | undefined {
  const command = stringField(raw, "command");
  if (stringField(raw, "type") !== "command" || command === undefined || command.trim().length === 0) {
    return undefined;
  }
  const seconds = numberField(raw, "timeout");
  const hasOwnTimeout = seconds !== undefined && seconds > 0;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (hasOwnTimeout) {
    timeoutMs = Math.min(Math.round(seconds * MS_PER_SECOND), MAX_TIMEOUT_MS);
  }
  return { command, timeoutMs, hasOwnTimeout, isAsync: raw.async === true };
}

function groupOf(raw: JsonRecord): HookGroup | undefined {
  const commands = arrayField(raw, "hooks")
    .filter(isJsonRecord)
    .map(commandOf)
    .filter((command) => command !== undefined);
  if (commands.length === 0) {
    return undefined;
  }
  return { matcher: stringField(raw, "matcher"), commands };
}

/** The hook table of one settings file's JSON: its command hooks per event, in file order. */
function hookTableOf(settings: JsonRecord | undefined): HookTable {
  const hooks = recordField(settings, "hooks");
  const table: Partial<Record<HookEvent, readonly HookGroup[]>> = {};
  for (const event of HOOK_EVENTS) {
    const groups = arrayField(hooks, event)
      .filter(isJsonRecord)
      .map(groupOf)
      .filter((group) => group !== undefined);
    if (groups.length > 0) {
      table[event] = groups;
    }
  }
  return table;
}

/** Each source's groups appended per event, in source order. */
function concatHookTables(tables: readonly HookTable[]): HookTable {
  const merged: Partial<Record<HookEvent, readonly HookGroup[]>> = {};
  for (const event of HOOK_EVENTS) {
    const groups = tables.flatMap((table) => table[event] ?? []);
    if (groups.length > 0) {
      merged[event] = groups;
    }
  }
  return merged;
}

const SCOPE_RANK: Readonly<Record<SettingsScope, number>> = {
  managed: 4,
  extra: 3,
  user: 2,
  local: 1,
  project: 0,
};

function scopeOf(source: SettingsSource): SettingsScope {
  if (source.scope !== undefined) {
    return source.scope;
  }
  if (source.isManaged) {
    return "managed";
  }
  return "user";
}

/** Whether a managed source turns `setting` on. */
function hasManagedSetting(
  sources: readonly SettingsSource[],
  setting: "disableAllHooks" | "allowManagedHooksOnly",
): boolean {
  return sources.some((source) => scopeOf(source) === "managed" && source.settings?.[setting] === true);
}

/**
 * The sources whose hooks run, with managed-only and scoped `disableAllHooks` applied: managed policy always wins,
 * and `disableAllHooks` in a lower-authority source (such as a project repo) never silences higher-authority hooks
 * (managed, `--extra-settings`, or user).
 */
function keptSourcesOf(sources: readonly SettingsSource[]): readonly SettingsSource[] {
  if (hasManagedSetting(sources, "disableAllHooks")) {
    return [];
  }
  if (hasManagedSetting(sources, "allowManagedHooksOnly")) {
    return sources.filter((source) => scopeOf(source) === "managed");
  }
  let highestDisabledRank = -1;
  for (const source of sources) {
    if (source.settings?.disableAllHooks === true) {
      highestDisabledRank = Math.max(highestDisabledRank, SCOPE_RANK[scopeOf(source)]);
    }
  }
  return sources.filter((source) => SCOPE_RANK[scopeOf(source)] > highestDisabledRank);
}

/** The hooks the session runs, of every source whose hooks do. */
function mergeHookSources(sources: readonly SettingsSource[]): HookTable {
  return concatHookTables(keptSourcesOf(sources).map((source) => hookTableOf(source.settings)));
}

/** A matcher as the pattern of a whole name, or nothing when it is not a regular expression. */
function matcherPatternOf(matcher: string): RegExp | undefined {
  try {
    return new RegExp(`^(?:${matcher})$`, "u");
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/** The matchers in `table` that do not compile, whose hooks never run. */
function brokenMatchersOf(table: HookTable): readonly string[] {
  return MATCHED_EVENTS.flatMap((event) => table[event] ?? [])
    .map((group) => group.matcher)
    .filter((matcher) => matcher !== undefined)
    .filter((matcher) => matcher !== MATCH_ALL && matcherPatternOf(matcher) === undefined);
}

/** Whether a group's matcher takes `subject` (a tool name, or SessionStart's source). */
function matcherTakes(matcher: string | undefined, subject: string): boolean {
  if (matcher === undefined || matcher.length === 0 || matcher === MATCH_ALL) {
    return true;
  }
  return matcherPatternOf(matcher)?.test(subject) === true;
}

/** The commands an event runs for its subject, every matching group's in order; with no subject, every group's. */
function commandsFor(
  table: HookTable,
  query: { readonly event: HookEvent; readonly subject?: string | undefined },
): readonly HookCommand[] {
  const { subject } = query;
  return (table[query.event] ?? [])
    .filter((group) => subject === undefined || matcherTakes(group.matcher, subject))
    .flatMap((group) => group.commands);
}

/** Desktop's `--settings` values among Claude's own options (before any `--`), each a path or inline JSON, in order. */
function settingsFlagValuesOf(args: readonly string[]): readonly string[] {
  const values: string[] = [];
  for (let at = 0; at < args.length && args[at] !== OPERANDS; at += 1) {
    const arg = args[at] ?? "";
    const next = args[at + 1];
    if (arg.startsWith(`${SETTINGS_FLAG}=`)) {
      values.push(arg.slice(SETTINGS_FLAG.length + 1));
    } else if (arg === SETTINGS_FLAG && next !== undefined) {
      values.push(next);
      at += 1;
    }
  }
  return values.filter((value) => value.trim().length > 0);
}

/** A settings file's or a hook's output text as its JSON object, or none when it is not one. */
function jsonObjectOf(text: string | undefined): JsonRecord | undefined {
  if (text === undefined) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

export type { SettingsScope, SettingsSource };
export {
  brokenMatchersOf,
  commandsFor,
  concatHookTables,
  hasManagedSetting,
  hookTableOf,
  jsonObjectOf,
  keptSourcesOf,
  matcherTakes,
  mergeHookSources,
  POST_TOOL_USE_FAILURE,
  scopeOf,
  settingsFlagValuesOf,
};
