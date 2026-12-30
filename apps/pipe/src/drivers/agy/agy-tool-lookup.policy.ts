import { arrayField, isJsonRecord, recordField } from "../../acp/acp-json.policy.ts";

import type { JsonRecord, JsonValue } from "../../acp/acp-json.types.ts";

import type { ToolLookup } from "../../stream/tool-lookup.types.ts";

const SAFE_LABEL = /^[a-zA-Z0-9_.-]+$/u;

const key = "antigravity/alwaysLoad";

/** Project one list page at the server boundary. This is a loading hint, never
 * permission to invoke the tool. Only a real boolean true opts a tool in.
 * Omitted policy leaves unmarked tools under the native client's control. */
function nativeList(page: JsonRecord, lookup: ToolLookup): JsonRecord {
  if (!Array.isArray(page.tools)) {
    return page;
  }
  let changed = false;
  const tools = page.tools.map((tool: JsonValue) => {
    if (!isJsonRecord(tool) || typeof tool.name !== "string" || !(tool.name !== undefined)) {
      return tool;
    }
    const meta = recordField(tool, "_meta");
    if (tool._meta !== undefined && !meta) {
      return tool;
    }
    if (meta?.[key] === true || (lookup.mode !== "off" && meta?.[lookup.upfrontKey] !== true)) {
      return tool;
    }
    changed = true;
    return { ...tool, _meta: { ...meta, [key]: true } };
  });
  if (changed) {
    return { ...page, tools };
  }
  return page;
}

function eagerCount(tools: readonly JsonValue[]): number {
  return tools.filter((tool) => isJsonRecord(tool) && recordField(tool, "_meta")?.[key] === true).length;
}

/** The native config is parsed before a loopback request is possible. Give
 * ToSpec the same per-name hint when the SDK already supplied the definition.
 * Only include actual names on this server. Never use a wildcard, hints as
 * instructions, or an earlier generation's entries after replacement. */
function upfrontNames(
  manifests: ReadonlyMap<string, { readonly toolsListResult?: JsonRecord | undefined }>,
  lookup: ToolLookup,
): ReadonlyMap<string, readonly string[]> {
  const byServer = new Map<string, string[]>();
  for (const [server, manifest] of manifests) {
    if (manifest.toolsListResult) {
      const page = nativeList(manifest.toolsListResult, lookup);
      const names = arrayField(page, "tools")
        .filter(isJsonRecord)
        .filter((tool) => recordField(tool, "_meta")?.[key] === true)
        .map((tool) => tool.name)
        .filter((name): name is string => typeof name === "string" && SAFE_LABEL.test(name));
      if (names.length > 0) {
        byServer.set(server, names);
      }
    }
  }
  return byServer;
}

export { eagerCount, nativeList, upfrontNames };
