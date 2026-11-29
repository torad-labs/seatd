// Checks a value parsed from JSON against the shape a writer gave it: the fields it must hold, their kinds, and which
// may be left out. A key the value holds beyond its shape is allowed, so a later writer may add fields that an
// earlier reader skips. Used where seatd reads back JSON it stored itself and must fail on anything it did not write.

/** A field the object itself holds: never one it inherits. */
function ownFieldOf(value: Readonly<Record<string, unknown>>, key: string): unknown {
  if (!Object.hasOwn(value, key)) {
    return undefined;
  }
  return value[key];
}

function isOptionalRule(rule: JsonShapeRule): boolean {
  return "isOptional" in rule && rule.isOptional === true;
}

function keepsRule(value: unknown, rule: JsonShapeRule): boolean {
  if (value === undefined) {
    return isOptionalRule(rule);
  }
  if ("type" in rule) {
    return typeof value === rule.type;
  }
  if ("oneOf" in rule) {
    return typeof value === "string" && rule.oneOf.includes(value);
  }
  if ("shape" in rule) {
    return keepsShape(value, rule.shape);
  }
  return Array.isArray(value) && value.every((entry) => keepsShape(entry, rule.listOf));
}

/** What one field must be. */
export type JsonShapeRule =
  | { readonly type: "string" | "number" | "boolean"; readonly isOptional?: boolean }
  | { readonly oneOf: readonly string[]; readonly isOptional?: boolean }
  | { readonly shape: JsonShape; readonly isOptional?: boolean }
  | { readonly listOf: JsonShape };

/** The fields an object must hold, by name. */
export interface JsonShape {
  readonly [key: string]: JsonShapeRule;
}

/** A JSON object: neither null nor a list. */
export function isJsonRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether `value` is an object holding every field of `shape` as its rule says. */
export function keepsShape(value: unknown, shape: JsonShape): boolean {
  if (!isJsonRecord(value)) {
    return false;
  }
  return Object.entries(shape).every(([key, rule]) => keepsRule(ownFieldOf(value, key), rule));
}
