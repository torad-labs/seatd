import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/* Shared answer-map and annotation codecs used by both `pipeControl` and `pipeInput` control frames. */

interface PipeControlQuestionAnnotation {
  readonly notes?: string | undefined;
}

function parseAnswerMap(
  value: JsonValue | undefined,
  label: string,
): ParseResult<Readonly<Record<string, string>> | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(value)) {
    return malformed(`${label} must be an object`);
  }
  const map: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      return malformed(`${label}.${key} must be a string`);
    }
    map[key] = entry;
  }
  return ok(map);
}

function parseAnnotations(
  value: JsonValue | undefined,
  label: string,
): ParseResult<Readonly<Record<string, PipeControlQuestionAnnotation>> | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(value)) {
    return malformed(`${label} must be an object`);
  }
  const map: Record<string, PipeControlQuestionAnnotation> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isJsonObjectValue(entry)) {
      return malformed(`${label}.${key} must be an object`);
    }
    if (entry.notes !== undefined && typeof entry.notes !== "string") {
      return malformed(`${label}.${key}.notes must be a string`);
    }
    if (entry.notes === undefined) {
      map[key] = {};
    } else {
      map[key] = { notes: entry.notes };
    }
  }
  return ok(map);
}

function annotationsJsonOf(annotations: Readonly<Record<string, PipeControlQuestionAnnotation>>): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [key, entry] of Object.entries(annotations)) {
    if (entry.notes === undefined) {
      out[key] = {};
    } else {
      out[key] = { notes: entry.notes };
    }
  }
  return out;
}

export type { PipeControlQuestionAnnotation };
export { annotationsJsonOf, parseAnnotations, parseAnswerMap };
