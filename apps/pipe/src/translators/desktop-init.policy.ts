import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command } from "../stream/operation.types.ts";

const MATCHER = /^[A-Za-z0-9_-]+$/u;
function init(id: string, request: JsonRecord): Command {
  const refused: Command = { kind: "unmapped", name: "initialize", id, fields: request };
  if (
    Object.keys(request).some(
      (k) => !["subtype", "hooks", "settings", "additionalDirectories", "promptSuggestions"].includes(k),
    ) ||
    (request.promptSuggestions !== undefined && request.promptSuggestions !== false)
  ) {
    return refused;
  }
  const settings = initSettings(request);
  if (settings === undefined) {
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
    ...(folders.length > 0 && { folders }),
    ...settings,
  };
  return initHooks({ kind: "open", id, ...opening }, request, refused);
}
function initSettings(request: JsonRecord): { model?: string; effort?: string } | undefined {
  const settings = recordField(request, "settings");
  if (
    request.settings !== undefined &&
    (!settings || Object.keys(settings).some((k) => k !== "model" && k !== "effortLevel"))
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
