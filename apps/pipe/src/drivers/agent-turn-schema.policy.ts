import type { Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";

const MAX_SCHEMA_DEPTH = 16;

interface SchemaMatchContext {
  readonly defs: Fields | undefined;
  readonly depth: number;
}

function schemaDefsOf(rootSchema: Fields): Fields | undefined {
  if (isObject(rootSchema.$defs)) {
    return rootSchema.$defs;
  }
  if (isObject(rootSchema.definitions)) {
    return rootSchema.definitions;
  }
  return undefined;
}

function resolveSchemaRef(refPath: string, defs: Fields | undefined): Fields | undefined {
  for (const prefix of ["#/$defs/", "#/definitions/"] as const) {
    if (refPath.startsWith(prefix)) {
      const target = defs?.[refPath.slice(prefix.length)];
      if (isObject(target)) {
        return target;
      }
    }
  }
  return undefined;
}

function matchesPrimitiveType(value: unknown, typeName: string): boolean {
  switch (typeName) {
    case "object":
      return isObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    default:
      return false;
  }
}

function matchesTypeConstraint(value: unknown, rawType: unknown): boolean {
  if (rawType === undefined) {
    return true;
  }
  if (typeof rawType === "string") {
    return matchesPrimitiveType(value, rawType);
  }
  if (Array.isArray(rawType)) {
    return rawType.some((entry) => typeof entry === "string" && matchesPrimitiveType(value, entry));
  }
  return false;
}

function matchesCombinators(value: unknown, schema: Fields, context: SchemaMatchContext): boolean {
  if (Object.hasOwn(schema, "const") && value !== schema.const) {
    return false;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return false;
  }
  if (
    Array.isArray(schema.anyOf) &&
    !schema.anyOf.some((branch) => isObject(branch) && matchesSchemaNode(value, branch, context))
  ) {
    return false;
  }
  if (Array.isArray(schema.oneOf)) {
    const matchCount = schema.oneOf.filter(
      (branch) => isObject(branch) && matchesSchemaNode(value, branch, context),
    ).length;
    if (matchCount !== 1) {
      return false;
    }
  }
  return true;
}

function schemaPropertiesOf(schema: Fields): Fields | undefined {
  const { properties } = schema;
  if (isObject(properties)) {
    return properties;
  }
  return undefined;
}

function matchesObjectConstraints(record: Fields, schema: Fields, context: SchemaMatchContext): boolean {
  if (
    Array.isArray(schema.required) &&
    !schema.required.every((key) => typeof key === "string" && Object.hasOwn(record, key))
  ) {
    return false;
  }
  const properties = schemaPropertiesOf(schema);
  const isClosed = schema.additionalProperties === false;
  for (const [key, fieldValue] of Object.entries(record)) {
    const propSchema = properties?.[key];
    if (propSchema === undefined) {
      if (isClosed) {
        return false;
      }
    } else if (isObject(propSchema) && !matchesSchemaNode(fieldValue, propSchema, context)) {
      return false;
    }
  }
  return true;
}

function matchesArrayConstraints(
  entries: readonly unknown[],
  schema: Fields,
  context: SchemaMatchContext,
): boolean {
  if (typeof schema.maxItems === "number" && entries.length > schema.maxItems) {
    return false;
  }
  if (typeof schema.minItems === "number" && entries.length < schema.minItems) {
    return false;
  }
  if (isObject(schema.items)) {
    const elementSchema = schema.items;
    return entries.every((entry) => matchesSchemaNode(entry, elementSchema, context));
  }
  return true;
}

function matchesSchemaNode(value: unknown, schema: Fields, context: SchemaMatchContext): boolean {
  if (context.depth > MAX_SCHEMA_DEPTH) {
    return false;
  }
  const next: SchemaMatchContext = { defs: context.defs, depth: context.depth + 1 };
  if (typeof schema.$ref === "string") {
    const target = resolveSchemaRef(schema.$ref, context.defs);
    return target !== undefined && matchesSchemaNode(value, target, next);
  }
  if (!(matchesTypeConstraint(value, schema.type) && matchesCombinators(value, schema, next))) {
    return false;
  }
  if (isObject(value)) {
    return matchesObjectConstraints(value, schema, next);
  }
  if (Array.isArray(value)) {
    return matchesArrayConstraints(value, schema, next);
  }
  return true;
}

function matchesExpectedSchema(candidate: Fields, expectedSchema: Fields): boolean {
  return matchesSchemaNode(candidate, expectedSchema, { defs: schemaDefsOf(expectedSchema), depth: 0 });
}

function extractFencedJsonCandidates(trimmed: string): readonly string[] {
  const pattern = /```(?:(?<lang>[a-zA-Z0-9_-]+)(?:[ \t]*\r?\n|[ \t]+)|[ \t]*\r?\n?)(?<body>[\s\S]*?)```/gu;
  const jsonTagged: string[] = [];
  const untagged: string[] = [];
  let match = pattern.exec(trimmed);
  while (match !== null) {
    const tag = match.groups?.lang?.toLowerCase();
    const body = match.groups?.body?.trim() ?? "";
    if (body.length > 0) {
      if (tag === "json" || tag === "jsonc") {
        jsonTagged.push(body);
      } else if (tag === undefined || tag === "") {
        untagged.push(body);
      }
    }
    match = pattern.exec(trimmed);
  }
  return [...jsonTagged.toReversed(), ...untagged.toReversed()];
}

function tryParseJsonObject(raw: string): Fields | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isObject(parsed)) {
      return parsed;
    }
    return undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return undefined;
  }
}

export { extractFencedJsonCandidates, matchesExpectedSchema, tryParseJsonObject };
