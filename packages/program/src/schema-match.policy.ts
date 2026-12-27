import { type Fields, MAX_ARRAY, MAX_DEPTH } from "./expr.policy.ts";
import {
  type FieldSchema,
  normalizeFieldSchema,
  type ObjectSchema,
  type SchemaRegistry,
  type Shape,
} from "./field-schema.policy.ts";
import { isRecord, json } from "./schema.policy.ts";

function matchesObject(
  schema: ObjectSchema,
  value: unknown,
  options: { readonly registry: SchemaRegistry; readonly depth: number },
): boolean {
  if (!isRecord(value)) {
    return false;
  }
  const required = schema.required ?? Object.keys(schema.properties);
  for (const key of required) {
    if (!Object.hasOwn(value, key)) {
      return false;
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    const prop = schema.properties[key];
    if (prop === undefined || !matchesFieldSchema(prop, entry, options)) {
      return false;
    }
  }
  return true;
}

function matchesFieldSchema(
  schema: FieldSchema,
  value: unknown,
  options: { readonly registry?: SchemaRegistry; readonly depth?: number } = {},
): boolean {
  const depth = options.depth ?? 0;
  const registry = options.registry ?? {};
  if (depth > MAX_DEPTH) {
    return false;
  }
  if (typeof schema === "string") {
    if (schema === "null") {
      return value === null;
    }
    if (schema === "number") {
      return typeof value === "number" && Number.isFinite(value);
    }
    return typeof value === schema;
  }
  const next = { registry, depth: depth + 1 };
  switch (schema.kind) {
    case "literal":
      return value === schema.value;
    case "nullable":
      return value === null || matchesFieldSchema(schema.of, value, next);
    case "union":
      return schema.variants.some((variant) => matchesFieldSchema(variant, value, next));
    case "ref": {
      const target = registry[schema.name];
      return target !== undefined && matchesFieldSchema(target, value, next);
    }
    case "array":
      return (
        Array.isArray(value) &&
        value.length <= (schema.maxLength ?? MAX_ARRAY) &&
        value.every((entry) => matchesFieldSchema(schema.element, entry, next))
      );
    case "object":
      return matchesObject(schema, value, next);
    default:
      return false;
  }
}

function matchesShape(shape: Shape, value: unknown, registry: SchemaRegistry = {}): value is Fields {
  if (!(isRecord(value) && json(value, new Set()))) {
    return false;
  }
  for (const [key, field] of Object.entries(shape)) {
    const isOptional = typeof field !== "string" && field.kind === "nullable";
    if (!Object.hasOwn(value, key)) {
      if (!isOptional) {
        return false;
      }
    } else if (!matchesFieldSchema(field, value[key], { registry })) {
      return false;
    }
  }
  return Object.keys(value).every((key) => Object.hasOwn(shape, key));
}

function sameFieldSchema(left: FieldSchema, right: FieldSchema): boolean {
  return JSON.stringify(normalizeFieldSchema(left)) === JSON.stringify(normalizeFieldSchema(right));
}

function sameShape(left: Shape, right: Shape): boolean {
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) {
    return false;
  }
  return keys.every((key) => {
    const leftField = left[key];
    const rightField = right[key];
    return leftField !== undefined && rightField !== undefined && sameFieldSchema(leftField, rightField);
  });
}

export { matchesFieldSchema, matchesShape, sameFieldSchema, sameShape };
