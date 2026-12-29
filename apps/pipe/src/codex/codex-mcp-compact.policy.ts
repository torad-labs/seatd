import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { argumentSignatureOf, groupedArgumentsOf } from "./codex-mcp-signature.policy.ts";

/*
 * Compacts Claude Desktop SDK MCP `tools/list` schemas for the Codex translator, which still serves each tool within
 * `DEFAULT_TOOL_BYTES` as it did while this sat on the bridge it shares with `seatd-pipe --agy`. A tool keeps as
 * much of what its arguments are as fits: one sent with a bare `{ type: "object" }` was called with wrong shapes
 * (`wrap_up`'s `actions` as strings), since nothing the model is shown says what to send. `seatd-pipe --agy` no
 * longer shortens anything (`acp/acp-agy-registration.policy.ts`); whether Codex needs this was not measured.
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
  let description = "See server instructions for full parameters.";
  if (shortDesc.length > 0) {
    description = `${shortDesc} See server instructions for full parameters.`;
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
  const groups = groupedArgumentsOf(inputSchema);
  if (groups === undefined) {
    return undefined;
  }
  return describedToolOf(tool, `Args by type (details in server instructions): ${groups}`, maxBytes);
}

/**
 * One tool within `maxBytes`: try the typed schema with shorter prose, then a typed signature,
 * then arguments grouped by type, and only then a bare pointer to the server's instructions.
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

/** Compacts a JSON-RPC `tools/list` result: every tool is kept, each within `DEFAULT_TOOL_BYTES`. */
function compactMcpToolsListResult(toolsListResult: JsonRecord): JsonRecord {
  const rawTools = toolsListResult.tools;
  if (!Array.isArray(rawTools)) {
    return toolsListResult;
  }
  const compactedTools: JsonValue[] = [];
  for (const entry of rawTools) {
    if (isJsonRecord(entry)) {
      compactedTools.push(compactToolRecord(entry, DEFAULT_TOOL_BYTES));
    } else {
      compactedTools.push(entry);
    }
  }
  return { ...toolsListResult, tools: compactedTools };
}

export { clipProse, compactMcpToolsListResult };
