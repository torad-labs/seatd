import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { isEagerTool } from "./acp-mcp-share.policy.ts";
import type { ServerShare } from "./acp-mcp-share.types.ts";
import { argumentNamesOf, argumentSignatureOf } from "./acp-mcp-signature.policy.ts";

/*
 * Compacts Claude Desktop SDK MCP `tools/list` schemas for `agy`, which declares every MCP tool to the model up
 * front and holds all of them, with skills and subagents, to one 20,000-token customization budget: a tool past it
 * is switched off and its calls refused (`tool … is not enabled for server …`), largest first. Measured on
 * November 24, 2026 with a probe server: about 23 KB of enum-heavy tools or 50 KB of small ones stay enabled beside
 * the global skills. So each tool is held to its server's `toolBytes` (`acp-mcp-share.policy.ts`), and within that it keeps as much of what its
 * arguments are as fits. A tool sent with a bare `{ type: "object" }` was called with wrong shapes (`wrap_up`'s
 * `actions` as strings), since nothing the model is shown says what to send.
 */

const MAX_TOOL_DESC_CHARS = 80;
const SHORT_TOOL_DESC_CHARS = 40;
const TYPED_DESC_LIMITS: readonly number[] = [MAX_TOOL_DESC_CHARS, SHORT_TOOL_DESC_CHARS];
const DEEP_SIGNATURE = 4;
const SHALLOW_SIGNATURE = 2;
const FLAT_SIGNATURE = 1;
const SIGNATURE_DEPTHS: readonly number[] = [DEEP_SIGNATURE, SHALLOW_SIGNATURE, FLAT_SIGNATURE];
const MIN_SIGNED_DESC_CHARS = 24;
const MAX_FALLBACK_DESC_CHARS = 80;
const DEFAULT_TOOL_BYTES = 380;
const MIN_SENTENCE_CHARS = 20;
const SENTENCE_END_PATTERN = /[.!?](?:\s|$)/u;
const DROPPED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "examples",
  "description",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "default",
  "title",
]);
const SCHEMA_MAP_KEYS = new Set([
  "properties",
  "$defs",
  "definitions",
  "patternProperties",
  "dependentSchemas",
]);

function clipProse(raw: string, limit: number): string {
  const collapsed = raw.replace(/\s+/gu, " ").trim();
  if (collapsed.length <= limit) {
    return collapsed;
  }
  const head = collapsed.slice(0, limit);
  const sentenceEnd = head.search(SENTENCE_END_PATTERN);
  if (sentenceEnd >= MIN_SENTENCE_CHARS) {
    return head.slice(0, sentenceEnd + 1);
  }
  return `${collapsed.slice(0, limit - 1).trimEnd()}…`;
}

function compactSchemaMap(record: JsonRecord): JsonRecord {
  const entries: [string, JsonValue | undefined][] = [];
  for (const [key, child] of Object.entries(record)) {
    entries.push([key, compactSchemaValue(child)]);
  }
  return wireObject(entries);
}

function compactSchemaValue(value: JsonValue | undefined): JsonValue | undefined {
  if (Array.isArray(value)) {
    const compacted: JsonValue[] = [];
    for (const element of value) {
      const next = compactSchemaValue(element);
      if (next !== undefined) {
        compacted.push(next);
      }
    }
    return compacted;
  }
  if (!isJsonRecord(value)) {
    return value;
  }
  const entries: [string, JsonValue | undefined][] = [];
  for (const [key, child] of Object.entries(value)) {
    if (SCHEMA_MAP_KEYS.has(key) && isJsonRecord(child)) {
      entries.push([key, compactSchemaMap(child)]);
    } else if (!DROPPED_SCHEMA_KEYS.has(key)) {
      entries.push([key, compactSchemaValue(child)]);
    }
  }
  return wireObject(entries);
}

function fallbackCompactTool(tool: JsonRecord): JsonRecord {
  const name = stringField(tool, "name") ?? "";
  const rawDesc = stringField(tool, "description") ?? "";
  const shortDesc = clipProse(rawDesc, MAX_FALLBACK_DESC_CHARS);
  let description = "See instructions.md for full parameters.";
  if (shortDesc.length > 0) {
    description = `${shortDesc} See instructions.md for full parameters.`;
  }
  return wireObject([
    ["name", name],
    ["description", description],
    ["inputSchema", { type: "object" }],
  ]);
}

const DROPPED_TOOL_KEYS = new Set(["outputSchema", "$schema", "annotations", "title"]);

function typedToolOf(tool: JsonRecord, descriptionLimit: number): JsonRecord {
  const entries: [string, JsonValue | undefined][] = [];
  for (const [key, value] of Object.entries(tool)) {
    if (DROPPED_TOOL_KEYS.has(key)) {
      // Skip output schemas, annotations, titles, and meta-schema URIs to keep eager MCP tool declarations small.
    } else if (key === "description" && typeof value === "string") {
      const clipped = clipProse(value, descriptionLimit);
      if (clipped.length > 0) {
        entries.push([key, clipped]);
      }
    } else if (key === "inputSchema" && isJsonRecord(value)) {
      entries.push([key, compactSchemaValue(value)]);
    } else {
      entries.push([key, value]);
    }
  }
  return wireObject(entries);
}

function signedToolWith(tool: JsonRecord, description: string): JsonRecord {
  return wireObject([
    ["name", stringField(tool, "name") ?? ""],
    ["description", description],
    ["inputSchema", { type: "object" }],
  ]);
}

/** The tool with `args` as its description, behind as much of its own description as still fits; undefined when `args` alone does not. */
function describedToolOf(tool: JsonRecord, args: string, maxBytes: number): JsonRecord | undefined {
  const bare = signedToolWith(tool, args);
  const room = maxBytes - JSON.stringify(bare).length - 1;
  if (room < 0) {
    return undefined;
  }
  if (room >= MIN_SIGNED_DESC_CHARS) {
    const prose = clipProse(stringField(tool, "description") ?? "", Math.min(room, MAX_FALLBACK_DESC_CHARS));
    const described = signedToolWith(tool, `${prose} ${args}`.trim());
    if (JSON.stringify(described).length <= maxBytes) {
      return described;
    }
  }
  return bare;
}

/** The tool with its arguments said in its description, at the deepest nesting that fits; undefined when none does. */
function signedToolOf(tool: JsonRecord, maxBytes: number): JsonRecord | undefined {
  const inputSchema = recordField(tool, "inputSchema");
  for (const depth of SIGNATURE_DEPTHS) {
    const signature = argumentSignatureOf(inputSchema, depth);
    if (signature !== undefined) {
      const signed = describedToolOf(tool, `Args: ${signature}`, maxBytes);
      if (signed !== undefined) {
        return signed;
      }
    }
  }
  const names = argumentNamesOf(inputSchema);
  if (names === undefined) {
    return undefined;
  }
  return describedToolOf(tool, `Args, typed in instructions.md: ${names}`, maxBytes);
}

/**
 * One tool within `maxBytes`, keeping as much of what its arguments are as fits: its typed schema with
 * its description, the schema with a shorter description, its arguments as one line in the description, their names
 * alone, and only then a bare pointer to `instructions.md`.
 */
function compactToolRecord(tool: JsonRecord, maxBytes: number): JsonRecord {
  for (const descriptionLimit of TYPED_DESC_LIMITS) {
    const typed = typedToolOf(tool, descriptionLimit);
    if (JSON.stringify(typed).length <= maxBytes) {
      return typed;
    }
  }
  return signedToolOf(tool, maxBytes) ?? fallbackCompactTool(tool);
}

/**
 * Compacts a JSON-RPC `tools/list` result for `agy`. With no `share`, every tool is kept, each within
 * `DEFAULT_TOOL_BYTES`; with one, only the server's eager tools are kept, each within its `toolBytes`, and the rest
 * are reached through the dispatcher `share.dispatcher` that `dispatcherToolOf` builds.
 */
function compactMcpToolsListResult(
  toolsListResult: JsonRecord,
  share?: { readonly server: ServerShare; readonly dispatcher: JsonRecord | undefined },
): JsonRecord {
  const rawTools = toolsListResult.tools;
  if (!Array.isArray(rawTools)) {
    return toolsListResult;
  }
  const maxBytes = share?.server.toolBytes ?? DEFAULT_TOOL_BYTES;
  const compactedTools: JsonValue[] = [];
  for (const entry of rawTools) {
    if (!isJsonRecord(entry)) {
      compactedTools.push(entry);
    } else if (share === undefined || isEagerTool(share.server, stringField(entry, "name") ?? "")) {
      compactedTools.push(compactToolRecord(entry, maxBytes));
    }
  }
  if (share?.dispatcher !== undefined) {
    compactedTools.push(share.dispatcher);
  }
  return { ...toolsListResult, tools: compactedTools };
}

export { clipProse, compactMcpToolsListResult };
