import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command } from "../stream/operation.types.ts";
import { initializeLookup } from "./desktop-lookup.policy.ts";

import { desktopOptions, metadata, sdkConfigs } from "./desktop-negotiation.policy.ts";

const MATCHER = /^[A-Za-z0-9_-]+$/u;
function toolsOf(
  request: JsonRecord,
  isHosted: boolean,
): Extract<Command, { kind: "open" }>["tools"] | false {
  const names = arrayField(request, "sdkMcpServers").filter(
    (name): name is string =>
      typeof name === "string" && name.trim().length > 0 && name !== "." && name !== "..",
  );
  const manifests = recordField(request, "sdkMcpServerManifests");
  const configs = recordField(request, sdkConfigs);
  if (!isHosted && request.sdkMcpServerConfigs !== undefined && (!configs || Object.keys(configs).length)) {
    return false;
  }
  if (request.sdkMcpServerManifests !== undefined && !manifests) {
    return false;
  }
  if (
    request.sdkMcpServers !== undefined &&
    (!Array.isArray(request.sdkMcpServers) || names.length !== request.sdkMcpServers.length)
  ) {
    return false;
  }
  if (new Set(names).size !== names.length) {
    return false;
  }

  if (!validManifests(names, manifests)) {
    return false;
  }
  if (names.length > 0) {
    return { names, manifests: manifests ?? {} };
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
function init(id: string, request: JsonRecord): Command {
  const desktop = desktopOptions(request);
  const refused: Command = { kind: "unmapped", name: "initialize", id, fields: request };
  if (hasInvalidKeys(request, desktop !== undefined)) {
    return refused;
  }
  const lookup = initializeLookup(request.settings, request.managedSettings);
  if (lookup === false) {
    return refused;
  }
  const settings = initSettings(request);
  const tools = toolsOf(request, desktop !== undefined);
  if (
    settings === undefined ||
    tools === false ||
    (request.forwardSubagentText !== undefined && request.forwardSubagentText !== true)
  ) {
    return refused;
  }
  const folders = arrayField(request, "additionalDirectories").filter(
    (p): p is string => typeof p === "string" && p.trim().length > 0,
  );
  if (
    request.additionalDirectories !== undefined &&
    (!Array.isArray(request.additionalDirectories) || folders.length !== request.additionalDirectories.length)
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
