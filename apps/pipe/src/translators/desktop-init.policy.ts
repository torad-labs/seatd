import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import type { JsonRecord } from "../acp/acp-json.types.ts";
import type { Command } from "../stream/operation.types.ts";
import { initializeLookup } from "./desktop-lookup.policy.ts";
import { desktopOptions, strayFields } from "./desktop-negotiation.policy.ts";

type Opening = Extract<Command, { kind: "open" }>;

/** The servers Desktop serves itself, each once, with what it says they list. Nothing of theirs is run here. */
function toolsOf(request: JsonRecord, omitted: string[]): Opening["tools"] {
  const asked = arrayField(request, "sdkMcpServers");
  const names = [
    ...new Set(
      asked.filter(
        (name): name is string =>
          typeof name === "string" && name.trim().length > 0 && name !== "." && name !== "..",
      ),
    ),
  ];
  if (names.length < asked.length) {
    omitted.push("sdkMcpServers");
  }
  const given = Object.entries(recordField(request, "sdkMcpServerManifests") ?? {});
  const known = given.filter(([name, value]) => names.includes(name) && isJsonRecord(value));
  if (known.length < given.length) {
    omitted.push("sdkMcpServerManifests");
  }
  if (names.length > 0) {
    return { names, manifests: Object.fromEntries(known) };
  }
}

/** The model and effort the opening names. Every other setting is the agent's own to have, and is named as left out. */
function settingsOf(request: JsonRecord, omitted: string[]): { model?: string; effort?: string } {
  const settings = recordField(request, "settings");
  const managed = recordField(request, "managedSettings");
  omitted.push(
    ...strayFields(settings, "settings."),
    ...strayFields(recordField(settings, "env"), "settings.env."),
    ...strayFields(managed, "managedSettings."),
    ...strayFields(recordField(managed, "env"), "managedSettings.env."),
  );
  const model = stringField(settings, "model");
  const effort = stringField(settings, "effortLevel");
  const isEffort = effort !== undefined && ["none", "low", "medium", "high", "xhigh", "max"].includes(effort);
  if (!isEffort && settings?.effortLevel !== undefined) {
    omitted.push("settings.effortLevel");
  }
  return { ...(model !== undefined && model !== "" && { model }), ...(isEffort && { effort }) };
}

function init(id: string, request: JsonRecord): Command {
  const desktop = desktopOptions(request);
  const { omitted } = desktop;
  const settings = settingsOf(request, omitted);
  const tools = toolsOf(request, omitted);
  const lookup = initializeLookup(request.settings, request.managedSettings);
  const asked = arrayField(request, "additionalDirectories");
  const folders = asked.filter((path): path is string => typeof path === "string" && path.trim().length > 0);
  if (folders.length < asked.length) {
    omitted.push("additionalDirectories");
  }
  return {
    kind: "open",
    id,
    desktop,
    ...(tools && { tools }),
    ...((tools || lookup.mode !== "default") && { lookup }),
    ...(folders.length > 0 && { folders }),
    ...settings,
  };
}

export { init };
