import type { AcpMcpServer } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import { parseDesktopMcpServers } from "../acp/acp-mcp.policy.ts";
import { agyCatalogNameOf } from "../acp/acp-mcp-status.policy.ts";
import type { Command } from "../stream/operation.types.ts";
import type { ToolLookup } from "../stream/tool-lookup.types.ts";
import { combineLookup, initializeLookup, settingsLookup } from "./desktop-lookup.policy.ts";

import { desktopOptions, metadata, sdkConfigs } from "./desktop-negotiation.policy.ts";

const MATCHER = /^[A-Za-z0-9_-]+$/u;
const LOOKUP_ENV_KEY = "ENABLE_TOOL_SEARCH";

function externalOf(
  request: JsonRecord,
  isHosted: boolean,
  omitted?: string[],
): { readonly sdkNames: readonly string[]; readonly external: readonly AcpMcpServer[] } | false {
  if (request.mcpServers === undefined) {
    return { sdkNames: [], external: [] };
  }
  const raw = recordField(request, "mcpServers");
  if (!raw) {
    return false;
  }
  const parsed = parseDesktopMcpServers(raw);
  if (Object.keys(parsed.errors).length > 0) {
    if (!isHosted) {
      return false;
    }
    omitted?.push("mcpServers");
  }
  return { sdkNames: parsed.sdkNames, external: parsed.external };
}

function sdkNamesOf(request: JsonRecord): string[] | false {
  const names = arrayField(request, "sdkMcpServers").filter(
    (name): name is string =>
      typeof name === "string" && name.trim().length > 0 && name !== "." && name !== "..",
  );
  if (
    request.sdkMcpServers !== undefined &&
    (!Array.isArray(request.sdkMcpServers) || names.length !== request.sdkMcpServers.length)
  ) {
    return false;
  }
  if (new Set(names).size !== names.length) {
    return false;
  }
  return names;
}

function toolsOf(
  request: JsonRecord,
  isHosted: boolean,
  omitted?: string[],
): Extract<Command, { kind: "open" }>["tools"] | false {
  const names = sdkNamesOf(request);
  const manifests = recordField(request, "sdkMcpServerManifests");
  const configs = recordField(request, sdkConfigs);
  if (
    names === false ||
    (request.sdkMcpServerManifests !== undefined && !manifests) ||
    (!isHosted && request.sdkMcpServerConfigs !== undefined && (!configs || Object.keys(configs).length))
  ) {
    return false;
  }
  const externalParsed = externalOf(request, isHosted, omitted);
  if (externalParsed === false) {
    return false;
  }
  const combinedSdk = [...new Set([...names, ...externalParsed.sdkNames])];
  if (!validManifests(combinedSdk, manifests)) {
    return false;
  }
  const catalogKeys = [...combinedSdk, ...externalParsed.external.map((server) => server.name)].map(
    agyCatalogNameOf,
  );
  if (new Set(catalogKeys).size !== catalogKeys.length) {
    return false;
  }
  if (combinedSdk.length > 0 || externalParsed.external.length > 0) {
    return {
      names: combinedSdk,
      manifests: manifests ?? {},
      ...(externalParsed.external.length > 0 && { external: externalParsed.external }),
    };
  }
  return undefined;
}
function validManifests(names: string[], manifests: JsonRecord | undefined): boolean {
  for (const [name, value] of Object.entries(manifests ?? {})) {
    if (!(names.includes(name) && isJsonRecord(value))) {
      return false;
    }
    if (value.initializeResult !== undefined && !isJsonRecord(value.initializeResult)) {
      return false;
    }
    if (value.toolsListResult !== undefined && !Array.isArray(recordField(value, "toolsListResult")?.tools)) {
      return false;
    }
  }
  return true;
}
function hasInvalidKeys(request: JsonRecord, hasDesktop: boolean): boolean {
  return (
    Object.keys(request).some(
      (k) =>
        !(
          (hasDesktop && metadata.has(k)) ||
          [
            "subtype",
            "hooks",
            "settings",
            "managedSettings",
            "additionalDirectories",
            "promptSuggestions",
            "mcpServers",
            "sdkMcpServers",
            "sdkMcpServerManifests",
            sdkConfigs,
            "forwardSubagentText",
          ].includes(k)
        ),
    ) ||
    (!hasDesktop && request.promptSuggestions !== undefined && request.promptSuggestions !== false)
  );
}
function recordHostedOmissions(source: JsonRecord | undefined, prefix: string, omitted: string[]): void {
  for (const [key, value] of Object.entries(source ?? {})) {
    const isCarriedSetting =
      prefix === "settings." && (key === "model" || key === "effortLevel" || key === "env");
    const isCarriedManaged = prefix === "managedSettings." && key === "env";
    const isCarriedEnv =
      (prefix === "settings.env." || prefix === "managedSettings.env.") && key === LOOKUP_ENV_KEY;
    if (!(isCarriedSetting || isCarriedManaged || isCarriedEnv) && value !== false && value !== null) {
      omitted.push(`${prefix}${key}`);
    }
  }
}
function hostedSettingsOf(
  request: JsonRecord,
  omitted: string[],
): { readonly settings: { model?: string; effort?: string }; readonly lookup: ToolLookup } {
  const settings = recordField(request, "settings");
  const managed = recordField(request, "managedSettings");
  recordHostedOmissions(settings, "settings.", omitted);
  recordHostedOmissions(recordField(settings, "env"), "settings.env.", omitted);
  recordHostedOmissions(managed, "managedSettings.", omitted);
  recordHostedOmissions(recordField(managed, "env"), "managedSettings.env.", omitted);
  const model = stringField(settings, "model");
  const effort = stringField(settings, "effortLevel");
  const isValidEffort =
    effort !== undefined && ["none", "low", "medium", "high", "xhigh", "max"].includes(effort);
  if (!isValidEffort && settings?.effortLevel !== undefined) {
    omitted.push("settings.effortLevel");
  }
  const lookup = combineLookup(
    settingsLookup(request.settings, "initialize"),
    settingsLookup(request.managedSettings, "managedInitialize"),
  );
  return {
    settings: {
      ...(model !== undefined && model.length > 0 && { model }),
      ...(isValidEffort && { effort }),
    },
    lookup,
  };
}
function foldersOf(
  request: JsonRecord,
  desktop: Extract<Command, { kind: "open" }>["desktop"],
): readonly string[] | false {
  const folders = arrayField(request, "additionalDirectories").filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  if (
    request.additionalDirectories !== undefined &&
    (!Array.isArray(request.additionalDirectories) || folders.length !== request.additionalDirectories.length)
  ) {
    if (desktop === undefined) {
      return false;
    }
    desktop.omitted.push("additionalDirectories");
  }
  return folders;
}
function resolveOpeningSettings(
  request: JsonRecord,
  desktop: Extract<Command, { kind: "open" }>["desktop"],
): {
  readonly lookup: ToolLookup | false;
  readonly settings: { model?: string; effort?: string } | undefined;
} {
  if (desktop !== undefined) {
    return hostedSettingsOf(request, desktop.omitted);
  }
  return {
    lookup: initializeLookup(request.settings, request.managedSettings),
    settings: initSettings(request),
  };
}
function init(id: string, request: JsonRecord): Command {
  const desktop = desktopOptions(request);
  const refused: Command = { kind: "unmapped", name: "initialize", id, fields: request };
  if (hasInvalidKeys(request, desktop !== undefined)) {
    return refused;
  }
  const { lookup, settings } = resolveOpeningSettings(request, desktop);
  const tools = toolsOf(request, desktop !== undefined, desktop?.omitted);
  const folders = foldersOf(request, desktop);
  if (
    lookup === false ||
    settings === undefined ||
    tools === false ||
    folders === false ||
    (desktop === undefined &&
      request.forwardSubagentText !== undefined &&
      request.forwardSubagentText !== true)
  ) {
    return refused;
  }
  const opening = {
    ...(tools && { tools }),
    ...((tools || lookup.mode !== "default") && { lookup }),
    ...(folders.length > 0 && { folders }),
    ...settings,
  };
  if (desktop) {
    return { kind: "open", id, desktop, ...opening };
  }
  return initHooks({ kind: "open", id, ...opening }, request, refused);
}
function initSettings(request: JsonRecord): { model?: string; effort?: string } | undefined {
  const settings = recordField(request, "settings");
  if (
    request.settings !== undefined &&
    (!settings || Object.keys(settings).some((k) => k !== "model" && k !== "effortLevel" && k !== "env"))
  ) {
    return undefined;
  }
  const model = stringField(settings, "model");
  const effort = stringField(settings, "effortLevel");
  if (
    (settings?.model !== undefined && (model?.length ?? 0) === 0) ||
    (settings?.effortLevel !== undefined &&
      !(effort !== undefined && ["none", "low", "medium", "high", "xhigh", "max"].includes(effort)))
  ) {
    return undefined;
  }
  return { ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) };
}
function initHooks(
  opening: Extract<Command, { kind: "open" }>,
  request: JsonRecord,
  refused: Command,
): Command {
  const hooks = recordField(request, "hooks");
  if (request.hooks !== undefined && !hooks) {
    return refused;
  }
  if (!hooks || Object.keys(hooks).length === 0) {
    return opening;
  }
  const entries = arrayField(hooks, "PreToolUse");
  const [entry] = entries;
  if (Object.keys(hooks).length !== 1 || entries.length !== 1 || !isJsonRecord(entry)) {
    return refused;
  }
  const ids = arrayField(entry, "hookCallbackIds");
  const [callback] = ids;
  const matcher = stringField(entry, "matcher") ?? "*";
  if (
    ids.length !== 1 ||
    typeof callback !== "string" ||
    !callback ||
    (entry.matcher !== undefined && typeof entry.matcher !== "string") ||
    (matcher !== "*" && !MATCHER.test(matcher)) ||
    Object.keys(entry).some((k) => !["matcher", "hookCallbackIds", "onFailure"].includes(k)) ||
    (entry.onFailure !== undefined && entry.onFailure !== "block")
  ) {
    return refused;
  }
  return { ...opening, review: { callback, matcher } };
}

export { init };
