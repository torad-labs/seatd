/*
 * The JSON the stand-in `agy` reads and writes (`_acp-fake-agy.adapter.ts`), with the narrowing it needs. The
 * stand-in is the provider edge of the product check and imports nothing of seatd's, so it keeps its own.
 */

type Json = null | boolean | number | string | readonly Json[] | JsonObject;
interface JsonObject {
  readonly [key: string]: Json | undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` when it is an object, for reading a field of something that may be anything. */
function asObject(value: Json | undefined): JsonObject | undefined {
  if (isObject(value)) {
    return value;
  }
  return undefined;
}

function textOf(record: JsonObject | undefined, key: string): string | undefined {
  const value = record?.[key];
  if (typeof value === "string") {
    return value;
  }
  return undefined;
}

function objectOf(record: JsonObject | undefined, key: string): JsonObject | undefined {
  const value = record?.[key];
  if (isObject(value)) {
    return value;
  }
  return undefined;
}

function listOf(record: JsonObject | undefined, key: string): readonly Json[] {
  const value = record?.[key];
  if (Array.isArray(value)) {
    return value;
  }
  return [];
}

/** The object `text` holds, or none when it is not JSON or not an object. */
function parsed(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (isObject(value)) {
      return value;
    }
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  return undefined;
}

export type { Json, JsonObject };
export { asObject, isObject, listOf, objectOf, parsed, textOf };
