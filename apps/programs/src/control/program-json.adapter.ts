import { MAX_PROGRAM_PLAN_BYTES as MAX_PLAN_BYTES } from "@seatd/client/program-frames";
import type { ProgramJsonObject } from "@seatd/client/program-types";
import { isStateValue } from "@seatd/program/expr";
import type { Fields } from "@seatd/program/reactions";
import { isRecord } from "@seatd/program/schema";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";

function isFieldsObject(value: unknown): value is Fields {
  return isRecord(value) && isStateValue(value);
}

function required(word: string | undefined): string {
  if (word === undefined || word === "") {
    throw new Error("Expected a program argument");
  }
  return word;
}

async function json<T>(path: string | undefined): Promise<T> {
  const file = Bun.file(required(path));
  if (file.size > MAX_PLAN_BYTES) {
    throw new Error("Program input too large");
  }
  return await file.json();
}

async function jsonOrInlineObject(raw: string | undefined): Promise<ProgramJsonObject> {
  const input = required(raw);
  const trimmed = input.trim();
  let parsed: JsonValue;
  if (trimmed.startsWith("{")) {
    if (new TextEncoder().encode(trimmed).byteLength > MAX_PLAN_BYTES) {
      throw new Error("Program input too large");
    }
    parsed = JSON.parse(trimmed);
  } else {
    let filePath = input;
    if (trimmed.startsWith("@")) {
      filePath = required(trimmed.slice(1).trim());
    }
    parsed = await json<JsonValue>(filePath);
  }
  if (!isJsonObjectValue(parsed)) {
    throw new Error("Expected a JSON object payload");
  }
  return parsed;
}

async function parseRunInputOption(raw: string | undefined): Promise<Fields | undefined> {
  if (raw === undefined) {
    return undefined;
  }
  const parsed = await jsonOrInlineObject(raw);
  const cloned: unknown = JSON.parse(JSON.stringify(parsed));
  if (!isFieldsObject(cloned)) {
    throw new Error("Expected bounded JSON object for --input");
  }
  return cloned;
}

export { json, jsonOrInlineObject, parseRunInputOption, required };
