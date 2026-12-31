import type { Fields, StateValue } from "./expr.policy.ts";
import {
  byKey,
  compareKey,
  type FieldSchema,
  type ObjectSchema,
  type SchemaRegistry,
  type Shape,
  validateSchemaRegistry,
  validateShape,
} from "./field-schema.policy.ts";
import { isRecord, json } from "./schema.policy.ts";

/** Protocol-owned provenance keys populated by `agentTurnReceiptOf`, never requested from model JSON. */
const AGENT_PROVENANCE_FIELDS: ReadonlySet<string> = new Set<string>([
  "assisted",
  "checkpoint",
  "model",
  "session",
  "steerAction",
  "steerActor",
  "summary",
  "turnId",
  "turnOutcome",
  "turnProof",
  "usageQuantity",
]);

function isFieldsObject(value: unknown): value is Fields {
  return isRecord(value) && json(value, new Set());
}

function isStateArray(value: StateValue): value is readonly StateValue[] {
  return Array.isArray(value);
}

function canonicalStateValue(value: StateValue): StateValue {
  if (isStateArray(value)) {
    return value.map(canonicalStateValue);
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, StateValue> = {};
    for (const [key, child] of Object.entries(value).toSorted(byKey)) {
      out[key] = canonicalStateValue(child);
    }
    return out;
  }
  return value;
}

function canonicalJsonObject(record: Fields): Fields {
  const out: Record<string, StateValue> = {};
  for (const [key, child] of Object.entries(record).toSorted(byKey)) {
    out[key] = canonicalStateValue(child);
  }
  return out;
}

function objectSchemaToJson(node: ObjectSchema, usedRefs: Set<string>): Fields {
  const properties: Record<string, StateValue> = {};
  for (const [key, child] of Object.entries(node.properties).toSorted(byKey)) {
    properties[key] = fieldSchemaToJson(child, usedRefs);
  }
  const required = [...new Set(node.required ?? Object.keys(node.properties))].toSorted(compareKey);
  return {
    additionalProperties: false,
    properties,
    ...(required.length > 0 && { required }),
    type: "object",
  };
}

function fieldSchemaToJson(node: FieldSchema, usedRefs: Set<string>): Fields {
  if (typeof node === "string") {
    return { type: node };
  }
  switch (node.kind) {
    case "literal":
      if (node.value === null) {
        return { const: null, type: "null" };
      }
      return { const: node.value, type: typeof node.value };
    case "nullable":
      return { anyOf: [fieldSchemaToJson(node.of, usedRefs), { type: "null" }] };
    case "union":
      return { anyOf: node.variants.map((variant) => fieldSchemaToJson(variant, usedRefs)) };
    case "array":
      return {
        items: fieldSchemaToJson(node.element, usedRefs),
        ...(node.maxLength !== undefined && { maxItems: node.maxLength }),
        type: "array",
      };
    case "object":
      return objectSchemaToJson(node, usedRefs);
    case "ref":
      usedRefs.add(node.name);
      return { $ref: `#/$defs/${node.name}` };
    default: {
      const exhaustive: never = node;
      throw new Error(`Unsupported field schema: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function expandUsedDefs(registry: SchemaRegistry, initialRefs: ReadonlySet<string>): Fields | undefined {
  if (initialRefs.size === 0) {
    return undefined;
  }
  const defs: Record<string, StateValue> = {};
  const queue = [...initialRefs];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const refName = queue.shift();
    if (refName !== undefined && !visited.has(refName)) {
      visited.add(refName);
      const target = registry[refName];
      if (target === undefined) {
        throw new Error(`Unknown schema reference in agent outcome: ${refName}`);
      }
      const nestedRefs = new Set<string>();
      defs[refName] = fieldSchemaToJson(target, nestedRefs);
      for (const next of nestedRefs) {
        if (!visited.has(next)) {
          queue.push(next);
        }
      }
    }
  }
  return canonicalJsonObject(defs);
}

/** Derives a deterministic JSON Schema from an outcome `Shape`, omitting protocol provenance fields. */
function deriveOutcomeExpectedSchema(shape: Shape, schemas: SchemaRegistry = {}): Fields | undefined {
  const normalizedRegistry = validateSchemaRegistry(schemas);
  validateShape(shape, normalizedRegistry);
  const properties: Record<string, StateValue> = {};
  const required: string[] = [];
  const usedRefs = new Set<string>();
  for (const [key, field] of Object.entries(shape).toSorted(byKey)) {
    if (!AGENT_PROVENANCE_FIELDS.has(key)) {
      properties[key] = fieldSchemaToJson(field, usedRefs);
      const isOptional = typeof field !== "string" && field.kind === "nullable";
      if (!isOptional) {
        required.push(key);
      }
    }
  }
  if (Object.keys(properties).length === 0) {
    return undefined;
  }
  const defs = expandUsedDefs(normalizedRegistry, usedRefs);
  return canonicalJsonObject({
    ...(defs !== undefined && { $defs: defs }),
    additionalProperties: false,
    properties,
    ...(required.length > 0 && { required: required.toSorted(compareKey) }),
    type: "object",
  });
}

export { AGENT_PROVENANCE_FIELDS, canonicalJsonObject, deriveOutcomeExpectedSchema, isFieldsObject };
