type Fields = Record<string, unknown>;
type ValueKind = "string" | "boolean" | "number" | "object" | "array" | "json";
type ResultSchema = Readonly<Record<string, ValueKind>>;

function isRecord(value: unknown): value is Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function json(value: unknown, ancestors: Set<unknown>): boolean {
  if (typeof value !== "object" || value === null) {
    return (
      value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)
    );
  }
  if (ancestors.has(value)) {
    return false;
  }
  ancestors.add(value);
  let valid = false;
  if (Array.isArray(value)) {
    valid = Object.keys(value).length === value.length && value.every((v) => json(v, ancestors));
  } else if (isRecord(value)) {
    valid = Object.values(value).every((v) => json(v, ancestors));
  }
  ancestors.delete(value);
  return valid;
}

function matches(type: string, value: unknown): boolean {
  if (type === "object") {
    return isRecord(value);
  }
  if (type === "array") {
    return Array.isArray(value);
  }
  return type === "json" || typeof value === type;
}

function validOutput(schema: ResultSchema, value: unknown): value is Fields {
  return (
    isRecord(value) &&
    json(value, new Set()) &&
    Object.entries(schema).every(([name, type]) => Object.hasOwn(value, name) && matches(type, value[name]))
  );
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export type { Fields, ResultSchema, ValueKind };
export { isRecord, json, matches, positive, text, validOutput };
