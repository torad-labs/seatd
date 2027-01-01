import { isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/* Shared answer codecs used by both `pipeControl` and `pipeInput` control frames. */

interface PipeControlQuestionAnnotation {
  readonly notes?: string | undefined;
}

function parseAnswerMap(
  value: JsonValue | undefined,
  label: string,
): ParseResult<Readonly<Record<string, string>> | undefined> {
  if (value === undefined) {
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
  if (value === undefined) {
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

/**
 * An answer to a request to use a tool. It names all three of what it answers, so it can reach no other call: the
 * program's request, the tool call that request is for, and the fingerprint of that call as its open prompt shows it.
 */
interface PipeControlPermissionAnswer {
  readonly requestId: string;
  readonly toolUseId: string;
  readonly fingerprint: string;
  readonly decision: "allow" | "deny";
  /** What the program is told of a denial. */
  readonly message?: string | undefined;
}

function isNamed(value: JsonValue | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parsePermissionAnswer(fields: JsonObject, label: string): ParseResult<PipeControlPermissionAnswer> {
  const { requestId, toolUseId, fingerprint, decision, message } = fields;
  if (!(isNamed(requestId) && isNamed(toolUseId) && isNamed(fingerprint))) {
    return malformed(`${label} requires requestId, toolUseId and fingerprint, each a non-empty string`);
  }
  if (decision !== "allow" && decision !== "deny") {
    return malformed(`${label} decision must be allow or deny`);
  }
  if (message !== undefined && (typeof message !== "string" || decision !== "deny")) {
    return malformed(`${label} message is a denial's reason: a string, with decision deny`);
  }
  return ok({ requestId, toolUseId, fingerprint, decision, ...(message !== undefined && { message }) });
}

function permissionAnswerJson(answer: PipeControlPermissionAnswer): JsonObject {
  const { requestId, toolUseId, fingerprint, decision, message } = answer;
  return { requestId, toolUseId, fingerprint, decision, ...(message !== undefined && { message }) };
}

export type { PipeControlPermissionAnswer, PipeControlQuestionAnnotation };
export { annotationsJsonOf, parseAnnotations, parseAnswerMap, parsePermissionAnswer, permissionAnswerJson };
