import type { JsonRecord, JsonValue } from "./acp-json.types.ts";

/*
 * Pure JSON record readers and wire-object builder for `seatd-pipe --agy`. `wireObject` constructs protocol
 * records with external snake_case keys cleanly without relaxing naming rules.
 */

function isJsonRecord(value: JsonValue | unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringField(record: JsonRecord | undefined, key: string): string | undefined {
  if (record === undefined) {
    return undefined;
  }
  const raw = record[key];
  if (typeof raw === "string") {
    return raw;
  }
  return undefined;
}

function numberField(record: JsonRecord | undefined, key: string): number | undefined {
  if (record === undefined) {
    return undefined;
  }
  const raw = record[key];
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  return undefined;
}

function arrayField(record: JsonRecord | undefined, key: string): readonly JsonValue[] {
  if (record === undefined) {
    return [];
  }
  const raw = record[key];
  if (Array.isArray(raw)) {
    return raw;
  }
  return [];
}

function recordField(record: JsonRecord | undefined, key: string): JsonRecord | undefined {
  if (record === undefined) {
    return undefined;
  }
  const raw = record[key];
  if (isJsonRecord(raw)) {
    return raw;
  }
  return undefined;
}

function wireObject(entries: readonly (readonly [string, JsonValue | undefined])[]): JsonRecord {
  const present: [string, JsonValue][] = [];
  for (const [key, value] of entries) {
    if (value !== undefined) {
      present.push([key, value]);
    }
  }
  return Object.fromEntries(present);
}

function readJsonRecordLine(raw: string, malformed?: () => void): JsonRecord | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      malformed?.();
      return undefined;
    }
    throw error;
  }
  return undefined;
}

function parseJsonRecordLine(raw: string): JsonRecord | undefined {
  return readJsonRecordLine(raw);
}

/** Object insertion order is not part of a schema. Array order is significant. */
function canonicalJsonOf(input: JsonRecord): string {
  return JSON.stringify(input, (_key: string, value: unknown): unknown => {
    if (!isJsonRecord(value)) {
      return value;
    }
    return Object.fromEntries(
      Object.keys(value)
        .sort(compareText)
        .map((key) => [key, value[key]]),
    );
  });
}

function byName(left: { readonly name: string }, right: { readonly name: string }): -1 | 0 | 1 {
  return compareText(left.name, right.name);
}

function compareText(left: string, right: string): -1 | 0 | 1 {
  if (left === right) {
    return 0;
  }
  if (left < right) {
    return -1;
  }
  return 1;
}

export {
  arrayField,
  byName,
  canonicalJsonOf,
  compareText,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  readJsonRecordLine,
  recordField,
  stringField,
  wireObject,
};
