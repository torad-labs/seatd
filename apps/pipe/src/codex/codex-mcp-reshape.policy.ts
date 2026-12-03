import type { JsonRecord, JsonValue, SdkBridgeOptions, SdkMcpManifest } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { compactMcpToolsListResult } from "./codex-mcp-compact.policy.ts";
import guides from "./codex-mcp-guides.json" with { type: "json" };
import { mcpToolReferenceForInstructions } from "./codex-mcp-reference.policy.ts";

/*
 * What the Codex translator has the shared loopback bridge (`acp/acp-mcp-bridge.adapter.ts`) answer of Desktop's SDK
 * MCP servers, kept as it was while the bridge did this for every agent: tools compacted
 * (`codex-mcp-compact.policy.ts`), `scope` required on `ccd_turn.update_plan`, the two session model tools pointed
 * at the model ids in their server's instructions, and each server's `instructions` (the guide of
 * `codex-mcp-guides.json` when it gives none) given a tool reference and the gateway's model ids. `seatd-pipe --acp` gives its agent every reply whole instead; whether Codex should too was
 * not measured, so nothing here changed.
 */

const MAX_LISTED_TOOLS = 8;
const UPDATE_PLAN_SCOPES: readonly string[] = ["first_task", "continuation", "new_task"];
const NOT_IN_CATALOG_NAME = /[^A-Za-z0-9_-]/gu;
const MODEL_TOOL_OF_SERVER: ReadonlyMap<string, string> = new Map([
  ["ccd_session", "start_session"],
  ["ccd_session_mgmt", "set_session_model"],
]);

function withRequiredScope(tool: JsonRecord): JsonRecord {
  if (stringField(tool, "name") !== "update_plan") {
    return tool;
  }
  const inputSchema = recordField(tool, "inputSchema");
  if (inputSchema === undefined) {
    return tool;
  }
  const existingRequired = arrayField(inputSchema, "required").filter(
    (entry): entry is string => typeof entry === "string",
  );
  let required = existingRequired;
  if (!existingRequired.includes("scope")) {
    required = ["scope", ...existingRequired];
  }
  const properties = recordField(inputSchema, "properties");
  if (properties === undefined || properties.scope === undefined) {
    return {
      ...tool,
      inputSchema: {
        ...inputSchema,
        required,
        properties: {
          scope: { type: "string", enum: [...UPDATE_PLAN_SCOPES] },
          ...(properties ?? {}),
        },
      },
    };
  }
  return { ...tool, inputSchema: { ...inputSchema, required } };
}

function withModelIdPointer(tool: JsonRecord, name: string): JsonRecord {
  if (tool.name !== name) {
    return tool;
  }
  const original = stringField(tool, "description")?.trim() ?? "";
  let description = "Model IDs: instructions.md";
  if (original.length > 0) {
    // A sentence break here would make compaction discard the tool's original purpose.
    description = `${description}; ${original}`;
  }
  return { ...tool, description };
}

/** Normalizes Desktop `tools/list` definitions before schema compaction and the instructions' tool reference. */
function withDesktopToolSchemas(
  serverName: string,
  toolsListResult: JsonRecord | undefined,
): JsonRecord | undefined {
  const catalogName = serverName.replace(NOT_IN_CATALOG_NAME, "_");
  const modelTool = MODEL_TOOL_OF_SERVER.get(catalogName);
  if (toolsListResult === undefined || (catalogName !== "ccd_turn" && modelTool === undefined)) {
    return toolsListResult;
  }
  const rawTools = toolsListResult.tools;
  if (!Array.isArray(rawTools)) {
    return toolsListResult;
  }
  const tools: JsonValue[] = [];
  for (const entry of rawTools) {
    if (!isJsonRecord(entry)) {
      tools.push(entry);
    } else if (modelTool === undefined) {
      tools.push(withRequiredScope(entry));
    } else {
      tools.push(withModelIdPointer(entry, modelTool));
    }
  }
  return { ...toolsListResult, tools };
}

function toolNamesOf(toolsListResult: JsonRecord | undefined): readonly string[] {
  const names: string[] = [];
  for (const entry of arrayField(toolsListResult, "tools")) {
    if (isJsonRecord(entry)) {
      const name = stringField(entry, "name");
      if (name !== undefined && name.length > 0) {
        names.push(name);
      }
    }
  }
  return names;
}

/** What a Desktop server that says nothing of itself is for (`codex-mcp-guides.json`), under either of its names. */
function guideOf(serverName: string): string | undefined {
  const known: Readonly<Record<string, string | undefined>> = guides;
  return known[serverName] ?? known[serverName.replace(NOT_IN_CATALOG_NAME, "_")];
}

function synthesizedMcpInstructionsOf(serverName: string, toolsListResult: JsonRecord | undefined): string {
  const guide = guideOf(serverName);
  if (guide !== undefined) {
    return guide;
  }
  const tools = toolNamesOf(toolsListResult);
  if (tools.length > 0) {
    const sample = tools.slice(0, MAX_LISTED_TOOLS).join(", ");
    return `Claude Desktop MCP server \`${serverName}\` (tools: ${sample}). Read each tool's schema file before calling via \`call_mcp_tool\`.`;
  }
  return `Claude Desktop MCP server \`${serverName}\`. Read each tool's schema file before calling via \`call_mcp_tool\`.`;
}

/** Ensures an MCP `initialize` result carries non-empty `instructions` plus full tool/parameter reference notes. */
function withMcpServerInstructions(
  serverName: string,
  initializeResult: JsonRecord,
  more: { readonly toolsListResult: JsonRecord | undefined; readonly extraNote: string | undefined },
): JsonRecord {
  const { toolsListResult, extraNote } = more;
  const existing = stringField(initializeResult, "instructions")?.trim();
  const hasExisting = existing !== undefined && existing.length > 0;
  const reference = mcpToolReferenceForInstructions(toolsListResult);
  const trimmedExtra = extraNote?.trim();
  const hasExtra = trimmedExtra !== undefined && trimmedExtra.length > 0;
  if (hasExisting && reference === undefined && !hasExtra) {
    return initializeResult;
  }
  let base = synthesizedMcpInstructionsOf(serverName, toolsListResult);
  if (hasExisting) {
    base = existing;
  }
  const parts: string[] = [base];
  if (reference !== undefined) {
    parts.push(reference);
  }
  if (hasExtra) {
    parts.push(trimmedExtra);
  }
  return { ...initializeResult, instructions: parts.join("\n\n") };
}

/** The reshaping the Codex translator asks of the shared bridge. */
function codexBridgeReshapeOf(options: {
  manifestOf(serverName: string): SdkMcpManifest | undefined;
  extraInstructionsOf(serverName: string): string | undefined;
}): NonNullable<SdkBridgeOptions["reshape"]> {
  return {
    initialize: (serverName: string, result: JsonRecord): JsonRecord =>
      withMcpServerInstructions(serverName, result, {
        toolsListResult: withDesktopToolSchemas(serverName, options.manifestOf(serverName)?.toolsListResult),
        extraNote: options.extraInstructionsOf(serverName),
      }),
    toolsList: (serverName: string, result: JsonRecord): JsonRecord =>
      compactMcpToolsListResult(withDesktopToolSchemas(serverName, result) ?? result),
  };
}

export { codexBridgeReshapeOf, withDesktopToolSchemas, withMcpServerInstructions };
