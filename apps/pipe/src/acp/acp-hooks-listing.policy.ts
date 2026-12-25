import type { JsonRecord } from "./acp.types.ts";
import type { HookCommand, HookEvent } from "./acp-hook-edge.types.ts";
import {
  hasManagedSetting,
  hookTableOf,
  keptSourcesOf,
  POST_TOOL_USE_FAILURE,
  type SettingsScope,
  type SettingsSource,
  scopeOf,
} from "./acp-hook-settings.policy.ts";

/*
 * What Desktop is told when it asks which hooks a session has (`get_hooks_listing`), in the shape Claude Code 2.1.358
 * answers it: the hooks the session runs, each with the settings it came from, the events it runs hooks for, and what
 * keeps other hooks out. A hook in the settings that the session never runs is not one of them: a `prompt` or `agent`
 * hook, one of an event `agy` has nothing for, or one a `disableAllHooks` silences. No hook carries an `editable` form,
 * since the session does not edit settings.
 */

/** An event as Desktop is told of it. */
interface EventRow extends JsonRecord {
  readonly name: HookEvent;
}

const EVENT_CATALOG: readonly EventRow[] = [
  { name: "PreToolUse", summary: "Before tool execution", supportsMatcher: true },
  { name: "PostToolUse", summary: "After tool execution", supportsMatcher: true },
  { name: POST_TOOL_USE_FAILURE, summary: "After tool execution fails", supportsMatcher: true },
  { name: "UserPromptSubmit", summary: "When the user submits a prompt", supportsMatcher: false },
  { name: "SessionStart", summary: "When a new session is started", supportsMatcher: true },
  { name: "Stop", summary: "Right before the agent concludes its response", supportsMatcher: false },
  { name: "SessionEnd", summary: "When a session is ending", supportsMatcher: false },
];

/** Claude Code's name for where a hook comes from, and the words it shows for it. */
const SOURCE_NAMES: Readonly<Record<SettingsScope, { readonly source: string; readonly label: string }>> = {
  managed: { source: "policySettings", label: "Enterprise managed settings" },
  user: { source: "userSettings", label: "User settings (~/.claude/settings.json)" },
  project: { source: "projectSettings", label: "Project settings (.claude/settings.json)" },
  local: { source: "localSettings", label: "Local settings (.claude/settings.local.json)" },
  extra: { source: "flagSettings", label: "Startup settings (--settings option)" },
};

const MS_PER_SECOND = 1000;
const WHITE_SPACE = /\s+/gu;

function hookRowOf(
  { command, timeoutMs, hasOwnTimeout, isAsync }: HookCommand,
  from: { readonly event: HookEvent; readonly matcher: string | undefined; readonly scope: SettingsScope },
): JsonRecord {
  const { source, label } = SOURCE_NAMES[from.scope];
  return {
    event: from.event,
    matcher: from.matcher ?? "",
    source,
    sourceLabel: label,
    type: "command",
    displayText: command.replaceAll(WHITE_SPACE, " ").trim(),
    commandText: command,
    contentLabel: "Command",
    ...(hasOwnTimeout && { timeout: timeoutMs / MS_PER_SECOND }),
    ...(isAsync && { runsInBackground: true }),
  };
}

/** The rows of one source's hooks for `event`, in file order. */
function rowsOf(source: SettingsSource, event: HookEvent): readonly JsonRecord[] {
  return (hookTableOf(source.settings)[event] ?? []).flatMap(({ matcher, commands }) =>
    commands.map((command) => hookRowOf(command, { event, matcher, scope: scopeOf(source) })),
  );
}

/** The answer to `get_hooks_listing` of a session whose hooks come from `sources`. */
function hooksListingOf(sources: readonly SettingsSource[]): JsonRecord {
  const kept = keptSourcesOf(sources);
  const byEvent = EVENT_CATALOG.map((row) => ({
    row,
    hooks: kept.flatMap((source) => rowsOf(source, row.name)),
  }));
  const hooks = byEvent.flatMap((event) => event.hooks);
  return {
    events: byEvent
      .filter((event) => event.hooks.length > 0)
      .map((event) => ({ ...event.row, hookCount: event.hooks.length })),
    hooks,
    eventCatalog: EVENT_CATALOG,
    policy: {
      disabledByPolicy: hasManagedSetting(sources, "disableAllHooks"),
      managedOnly: hasManagedSetting(sources, "allowManagedHooksOnly"),
      pluginOnly: false,
      allDisabled: hooks.length === 0 && sources.some(({ settings }) => settings?.disableAllHooks === true),
      policyHookCount: hooks.filter((hook) => hook.source === SOURCE_NAMES.managed.source).length,
    },
    hasBuiltInGuard: false,
  };
}

export { hooksListingOf };
