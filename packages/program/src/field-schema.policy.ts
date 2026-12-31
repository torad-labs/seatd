/**
 * Bounded scalar and structured field schemas (`FieldSchema`, `Shape`, `SchemaRegistry`)
 * used to validate event payloads, action inputs, outcomes and named schema references.
 */
import { isToken, MAX_ARRAY, MAX_DEPTH, MAX_KEYS, type Scalar } from "./expr.policy.ts";
import { isRecord } from "./schema.policy.ts";

type ScalarSchema = "boolean" | "string" | "number" | "null";

interface ObjectSchema {
  readonly kind: "object";
  readonly properties: Readonly<Record<string, FieldSchema>>;
  readonly required?: readonly string[];
}

interface ArraySchema {
  readonly kind: "array";
  readonly element: FieldSchema;
  readonly maxLength?: number;
}

interface UnionSchema {
  readonly kind: "union";
  readonly variants: readonly FieldSchema[];
}

interface NullableSchema {
  readonly kind: "nullable";
  readonly of: FieldSchema;
}

interface LiteralSchema {
  readonly kind: "literal";
  readonly value: Scalar | null;
}

interface RefSchema {
  readonly kind: "ref";
  readonly name: string;
}

type SchemaNode = ObjectSchema | ArraySchema | UnionSchema | NullableSchema | LiteralSchema | RefSchema;

type FieldSchema = ScalarSchema | SchemaNode;
type Shape = Readonly<Record<string, FieldSchema>>;
type SchemaRegistry = Readonly<Record<string, FieldSchema>>;

const SCALARS = new Set<string>(["boolean", "string", "number", "null"]);
const MIN_UNION_VARIANTS = 2;
type Order = -1 | 0 | 1;

function compareKey(left: string, right: string): Order {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function byKey([left]: readonly [string, unknown], [right]: readonly [string, unknown]): Order {
  return compareKey(left, right);
}

function validateObjectNode(
  node: Record<string, unknown>,
  registry: SchemaRegistry,
  options: { readonly depth: number; readonly refs: ReadonlySet<string> },
): void {
  const { properties, required } = node;
  if (!isRecord(properties) || Object.keys(properties).length > MAX_KEYS) {
    throw new Error("Invalid object schema properties");
  }
  for (const [key, child] of Object.entries(properties)) {
    if (!isToken(key)) {
      throw new Error(`Invalid schema property: ${key}`);
    }
    validateNode(child, registry, options);
  }
  if (
    required !== undefined &&
    (!Array.isArray(required) ||
      required.some((key) => typeof key !== "string" || !Object.hasOwn(properties, key)))
  ) {
    throw new Error("Invalid required property list");
  }
}

function validateRefNode(
  name: unknown,
  registry: SchemaRegistry,
  options: { readonly depth: number; readonly refs: ReadonlySet<string> },
): void {
  if (typeof name !== "string" || !isToken(name) || !Object.hasOwn(registry, name)) {
    throw new Error(`Unknown schema reference: ${String(name)}`);
  }
  if (options.refs.has(name)) {
    throw new Error(`Cyclic schema reference: ${name}`);
  }
  const refs = new Set(options.refs);
  refs.add(name);
  validateNode(registry[name], registry, { depth: options.depth, refs });
}

function validateArrayNode(
  node: Record<string, unknown>,
  registry: SchemaRegistry,
  options: { readonly depth: number; readonly refs: ReadonlySet<string> },
): void {
  const { maxLength, element } = node;
  if (
    maxLength !== undefined &&
    (typeof maxLength !== "number" ||
      !Number.isSafeInteger(maxLength) ||
      maxLength < 0 ||
      maxLength > MAX_ARRAY)
  ) {
    throw new Error("Invalid array schema maxLength");
  }
  validateNode(element, registry, options);
}

function validateUnionOrLiteral(
  node: Record<string, unknown>,
  registry: SchemaRegistry,
  next: { readonly depth: number; readonly refs: ReadonlySet<string> },
): void {
  if (node.kind === "union") {
    if (
      !Array.isArray(node.variants) ||
      node.variants.length < MIN_UNION_VARIANTS ||
      node.variants.length > MAX_KEYS
    ) {
      throw new Error("Invalid union schema variants");
    }
    for (const variant of node.variants) {
      validateNode(variant, registry, next);
    }
    return;
  }
  const { value } = node;
  if (
    value !== null &&
    typeof value !== "boolean" &&
    typeof value !== "string" &&
    !(typeof value === "number" && Number.isFinite(value))
  ) {
    throw new Error("Invalid literal schema value");
  }
}

function validateNode(
  node: unknown,
  registry: SchemaRegistry,
  options: { readonly depth: number; readonly refs: ReadonlySet<string> },
): void {
  if (options.depth > MAX_DEPTH) {
    throw new Error("Schema nesting exceeds bound");
  }
  if (typeof node === "string") {
    if (!SCALARS.has(node)) {
      throw new Error(`Invalid field schema: ${node}`);
    }
    return;
  }
  if (!isRecord(node) || typeof node.kind !== "string") {
    throw new Error("Invalid field schema");
  }
  const next = { depth: options.depth + 1, refs: options.refs };
  switch (node.kind) {
    case "object":
      validateObjectNode(node, registry, next);
      return;
    case "array":
      validateArrayNode(node, registry, next);
      return;
    case "union":
    case "literal":
      validateUnionOrLiteral(node, registry, next);
      return;
    case "nullable":
      validateNode(node.of, registry, next);
      return;
    case "ref":
      validateRefNode(node.name, registry, next);
      return;
    default:
      throw new Error(`Unknown schema kind: ${node.kind}`);
  }
}

function normalizeFieldSchema(node: FieldSchema): FieldSchema {
  if (typeof node === "string") {
    return node;
  }
  switch (node.kind) {
    case "object": {
      const properties: Record<string, FieldSchema> = {};
      for (const [key, child] of Object.entries(node.properties).toSorted(byKey)) {
        properties[key] = normalizeFieldSchema(child);
      }
      return {
        kind: "object",
        properties,
        ...(node.required !== undefined && { required: [...new Set(node.required)].toSorted(compareKey) }),
      };
    }
    case "array":
      return {
        kind: "array",
        element: normalizeFieldSchema(node.element),
        ...(node.maxLength !== undefined && { maxLength: node.maxLength }),
      };
    case "union":
      return { kind: "union", variants: node.variants.map(normalizeFieldSchema) };
    case "nullable":
      return { kind: "nullable", of: normalizeFieldSchema(node.of) };
    case "literal":
      return { kind: "literal", value: node.value };
    case "ref":
      return { kind: "ref", name: node.name };
    default:
      return node;
  }
}

function validateSchemaRegistry(registry: SchemaRegistry): SchemaRegistry {
  if (!isRecord(registry) || Object.keys(registry).length > MAX_KEYS) {
    throw new Error("Expected bounded schema registry");
  }
  const normalized: Record<string, FieldSchema> = {};
  for (const [key, entry] of Object.entries(registry).toSorted(byKey)) {
    if (!isToken(key)) {
      throw new Error(`Invalid schema name: ${key}`);
    }
    validateNode(entry, registry, { depth: 0, refs: new Set([key]) });
    normalized[key] = normalizeFieldSchema(entry);
  }
  return normalized;
}

function validateShape(shape: Shape, registry: SchemaRegistry): void {
  if (!isRecord(shape) || Object.keys(shape).length > MAX_KEYS) {
    throw new Error("Expected bounded program fields");
  }
  for (const [key, field] of Object.entries(shape)) {
    if (!isToken(key)) {
      throw new Error("Invalid program identity");
    }
    validateNode(field, registry, { depth: 0, refs: new Set() });
  }
}

function normalizeShape(shape: Shape): Shape {
  const normalized: Record<string, FieldSchema> = {};
  for (const [key, field] of Object.entries(shape).toSorted(byKey)) {
    normalized[key] = normalizeFieldSchema(field);
  }
  return normalized;
}

export type {
  ArraySchema,
  FieldSchema,
  LiteralSchema,
  NullableSchema,
  ObjectSchema,
  RefSchema,
  ScalarSchema,
  SchemaNode,
  SchemaRegistry,
  Shape,
  UnionSchema,
};
export { byKey, compareKey, normalizeFieldSchema, normalizeShape, validateSchemaRegistry, validateShape };
