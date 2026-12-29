import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "../acp/acp-json.policy.ts";

/*
 * A tool's arguments as one line, the shape a type would give them:
 * `{recap: string; ask?: string; actions?: {action?: 'commit'|'merge'; label?: string}[]}`.
 * It says what a JSON Schema says of names, nesting, optional fields and allowed values in about half the bytes, so
 * a tool whose schema does not fit the bytes a tool is given (`codex-mcp-compact.policy.ts`) still tells Codex what
 * to send. Past `depth` levels a nested object is named only as `object`.
 */

const SCALAR_KINDS: ReadonlyMap<string, string> = new Map([
  ["string", "string"],
  ["number", "number"],
  ["integer", "number"],
  ["boolean", "boolean"],
  ["null", "null"],
]);

function literalOf(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") {
    const quoted = JSON.stringify(value);
    if (quoted.includes("'") || quoted.includes("\\")) {
      return quoted;
    }
    return `'${quoted.slice(1, -1)}'`;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return JSON.stringify(value);
  }
  return undefined;
}

function literalsOf(schema: JsonRecord): readonly string[] {
  const literals: string[] = [];
  for (const entry of [...arrayField(schema, "enum"), schema.const]) {
    const literal = literalOf(entry);
    if (literal !== undefined) {
      literals.push(literal);
    }
  }
  return literals;
}

function variantsOf(schema: JsonRecord): readonly JsonRecord[] {
  return [...arrayField(schema, "anyOf"), ...arrayField(schema, "oneOf")].filter(isJsonRecord);
}

function objectShapeOf(schema: JsonRecord, depth: number): string {
  const properties = recordField(schema, "properties");
  if (properties === undefined || depth <= 0) {
    return "object";
  }
  const required = new Set(arrayField(schema, "required"));
  const fields: string[] = [];
  for (const [name, property] of Object.entries(properties)) {
    let mark = "?";
    if (required.has(name)) {
      mark = "";
    }
    let shape = "unknown";
    if (isJsonRecord(property)) {
      shape = shapeOf(property, depth - 1);
    }
    fields.push(`${name}${mark}: ${shape}`);
  }
  return `{${fields.join("; ")}}`;
}

function arrayShapeOf(schema: JsonRecord, depth: number): string {
  const itemSchema = recordField(schema, "items");
  if (itemSchema === undefined) {
    return "unknown[]";
  }
  const itemShape = shapeOf(itemSchema, depth);
  if (itemShape.includes("|") && !itemShape.startsWith("{")) {
    return `(${itemShape})[]`;
  }
  return `${itemShape}[]`;
}

function kindShapeOf(schema: JsonRecord, kind: string, depth: number): string {
  if (kind === "array") {
    return arrayShapeOf(schema, depth);
  }
  if (kind === "object") {
    return objectShapeOf(schema, depth);
  }
  return SCALAR_KINDS.get(kind) ?? "unknown";
}

function shapeOf(schema: JsonRecord, depth: number): string {
  const literals = literalsOf(schema);
  if (literals.length > 0) {
    return literals.join("|");
  }
  const variants = variantsOf(schema);
  if (variants.length > 0) {
    return [...new Set(variants.map((variant) => shapeOf(variant, depth)))].join("|");
  }
  const kinds = arrayField(schema, "type").filter((entry): entry is string => typeof entry === "string");
  if (kinds.length > 0) {
    return kinds.map((listed) => kindShapeOf(schema, listed, depth)).join("|");
  }
  const kind = stringField(schema, "type");
  if (kind !== undefined) {
    return kindShapeOf(schema, kind, depth);
  }
  if (recordField(schema, "properties") !== undefined) {
    return objectShapeOf(schema, depth);
  }
  return "unknown";
}

/** The arguments `inputSchema` describes, as one line; undefined when it names no argument. */
function argumentSignatureOf(inputSchema: JsonRecord | undefined, depth: number): string | undefined {
  const properties = recordField(inputSchema, "properties");
  if (inputSchema === undefined || properties === undefined || Object.keys(properties).length === 0) {
    return undefined;
  }
  return objectShapeOf(inputSchema, depth);
}

function shallowArgumentTypeOf(property: JsonValue | undefined): string {
  if (!isJsonRecord(property)) {
    return "unknown";
  }
  const kind = stringField(property, "type");
  return SCALAR_KINDS.get(kind ?? "") ?? shapeOf(property, 0);
}

/** Groups wide signatures by type. Scalar enum values stay in the full reference. */
function groupedArgumentsOf(inputSchema: JsonRecord | undefined): string | undefined {
  const properties = recordField(inputSchema, "properties");
  if (inputSchema === undefined || properties === undefined || Object.keys(properties).length === 0) {
    return undefined;
  }
  const required = new Set(arrayField(inputSchema, "required"));
  const groups = new Map<string, string[]>();
  for (const [name, property] of Object.entries(properties)) {
    let field = name;
    if (!required.has(name)) {
      field += "?";
    }
    const shape = shallowArgumentTypeOf(property);
    const fields = groups.get(shape);
    if (fields === undefined) {
      groups.set(shape, [field]);
    } else {
      fields.push(field);
    }
  }
  return Array.from(groups, ([shape, fields]) => `${shape}: ${fields.join(", ")}`).join("; ");
}

export { argumentSignatureOf, groupedArgumentsOf };
