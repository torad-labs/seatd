import type { JsonRecord } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";
import { clipProse } from "./codex-mcp-compact.policy.ts";

/*
 * The typed tool and parameter reference written into each Desktop MCP server's `instructions.md` for `agy`: every
 * tool's full description and every parameter's name, type, enum values, required flag and description, nested to
 * `MAX_PARAM_DEPTH`. It costs nothing of `agy`'s tool budget, since `agy` keeps it in a file the agent reads on demand.
 */

const MAX_GUIDE_TOOL_DESC_CHARS = 240;
const MAX_GUIDE_PARAM_DESC_CHARS = 240;
const MAX_PARAM_DEPTH = 3;

function requiredSetOf(schema: JsonRecord | undefined): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of arrayField(schema, "required")) {
    if (typeof entry === "string") {
      names.add(entry);
    }
  }
  return names;
}

function unionVariantsOf(rawProp: JsonRecord): readonly JsonRecord[] {
  const anyOf = arrayField(rawProp, "anyOf").filter(isJsonRecord);
  if (anyOf.length > 0) {
    return anyOf;
  }
  return arrayField(rawProp, "oneOf").filter(isJsonRecord);
}

function unionKindOf(rawProp: JsonRecord, depth: number): string | undefined {
  const variants = unionVariantsOf(rawProp);
  if (variants.length === 0 || depth >= MAX_PARAM_DEPTH) {
    return undefined;
  }
  const tags = new Set<string>();
  for (const variant of variants) {
    const variantKind = schemaKindOf(variant, depth + 1);
    if (variantKind !== undefined) {
      tags.add(variantKind);
    }
  }
  if (tags.size === 0) {
    return undefined;
  }
  return [...tags].join(" | ");
}

function arrayKindOf(rawProp: JsonRecord, depth: number): string {
  const itemSchema = recordField(rawProp, "items");
  if (itemSchema !== undefined && depth < MAX_PARAM_DEPTH) {
    const itemKind = schemaKindOf(itemSchema, depth + 1);
    if (itemKind !== undefined) {
      return `array<${itemKind}>`;
    }
  }
  return "array";
}

function schemaKindOf(rawProp: JsonRecord, depth: number): string | undefined {
  const enumValues = arrayField(rawProp, "enum").filter(
    (entry): entry is string | number | boolean =>
      typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean",
  );
  if (enumValues.length > 0) {
    return `enum: ${enumValues.map(String).join("|")}`;
  }
  const kind = stringField(rawProp, "type");
  if (kind === "array") {
    return arrayKindOf(rawProp, depth);
  }
  if (kind !== undefined && kind.length > 0) {
    return kind;
  }
  const unionKind = unionKindOf(rawProp, depth);
  if (unionKind !== undefined) {
    return unionKind;
  }
  if (recordField(rawProp, "properties") !== undefined) {
    return "object";
  }
  return undefined;
}

function paramTypeTagOf(rawProp: JsonRecord, isRequired: boolean, depth: number): string {
  const parts: string[] = [];
  const kind = schemaKindOf(rawProp, depth);
  if (kind !== undefined) {
    parts.push(kind);
  }
  if (isRequired) {
    parts.push("required");
  }
  if (parts.length === 0) {
    return "";
  }
  return ` (${parts.join(", ")})`;
}

function nestedParamLinesOf(rawProp: JsonRecord, depth: number): readonly string[] {
  if (depth >= MAX_PARAM_DEPTH) {
    return [];
  }
  if (recordField(rawProp, "properties") !== undefined) {
    return paramNoteLinesOf(rawProp, depth + 1);
  }
  const itemSchema = recordField(rawProp, "items");
  if (itemSchema !== undefined) {
    return nestedParamLinesOf(itemSchema, depth);
  }
  const lines: string[] = [];
  for (const variant of unionVariantsOf(rawProp)) {
    if (recordField(variant, "properties") !== undefined) {
      lines.push(...paramNoteLinesOf(variant, depth + 1));
    }
  }
  return lines;
}

function paramNoteLinesOf(inputSchema: JsonRecord | undefined, depth = 1): readonly string[] {
  const props = recordField(inputSchema, "properties");
  if (props === undefined) {
    return [];
  }
  const indent = "  ".repeat(depth);
  const required = requiredSetOf(inputSchema);
  const lines: string[] = [];
  for (const [propName, rawProp] of Object.entries(props)) {
    if (isJsonRecord(rawProp)) {
      const desc = stringField(rawProp, "description")?.trim() ?? "";
      const tag = paramTypeTagOf(rawProp, required.has(propName), depth);
      if (desc.length > 0) {
        lines.push(`${indent}- \`${propName}\`${tag}: ${clipProse(desc, MAX_GUIDE_PARAM_DESC_CHARS)}`);
      } else {
        lines.push(`${indent}- \`${propName}\`${tag}`);
      }
      lines.push(...nestedParamLinesOf(rawProp, depth));
    }
  }
  return lines;
}

function toolNoteLinesOf(tool: JsonRecord): readonly string[] {
  const name = stringField(tool, "name");
  if (name === undefined || name.length === 0) {
    return [];
  }
  const rawDesc = stringField(tool, "description")?.trim() ?? "";
  const paramLines = paramNoteLinesOf(recordField(tool, "inputSchema"));
  if (rawDesc.length === 0 && paramLines.length === 0) {
    return [];
  }
  const lines: string[] = [];
  if (rawDesc.length > 0) {
    lines.push(`- \`${name}\`: ${clipProse(rawDesc, MAX_GUIDE_TOOL_DESC_CHARS)}`);
  } else {
    lines.push(`- \`${name}\``);
  }
  lines.push(...paramLines);
  return lines;
}

/** Extracts a typed markdown tool/parameter reference from an uncompacted `tools/list` result for `instructions.md`. */
function mcpToolReferenceForInstructions(toolsListResult: JsonRecord | undefined): string | undefined {
  const rawTools = arrayField(toolsListResult, "tools");
  const lines: string[] = [];
  for (const entry of rawTools) {
    if (isJsonRecord(entry)) {
      lines.push(...toolNoteLinesOf(entry));
    }
  }
  if (lines.length === 0) {
    return undefined;
  }
  return `## Tool Reference\n${lines.join("\n")}`;
}

export { mcpToolReferenceForInstructions };
