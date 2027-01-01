import { MAX_PROGRAM_PLAN_BYTES as MAX_PLAN_BYTES } from "@seatd/client/program-frames";
import type { ProgramJsonObject } from "@seatd/client/program-types";
import { isStateValue } from "@seatd/program/expr";
import {
  type CheckObjective,
  compileProgram,
  type Fields,
  type ProgramPlan,
  type Source,
  verifyReactions,
} from "@seatd/program/reactions";
import { isRecord } from "@seatd/program/schema";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";

const PROGRAM_HINT =
  "Expected a compiled ProgramPlan (seatd build FILE -o plan.json), a .ts program or its --build-source JSON, or --objective FILE.";

function resolveProgramData(
  raw: unknown,
  supplied: unknown,
): { plan: ProgramPlan; objectiveSource: "derived" | "independent" | "embedded" } {
  if (!isRecord(raw)) {
    throw new Error(PROGRAM_HINT);
  }
  let objective = supplied;
  let objectiveSource: "derived" | "independent" | "embedded" = "independent";
  if (objective === undefined) {
    ({ objective } = raw);
    objectiveSource = "embedded";
  }
  let spec: CheckObjective | undefined;
  if (objective !== undefined) {
    if (!isRecord(objective)) {
      throw new Error(PROGRAM_HINT);
    }
    spec = JSON.parse(JSON.stringify(objective));
  }
  if (raw.objective === undefined && Array.isArray(raw.rules)) {
    const source: Source = JSON.parse(JSON.stringify(raw));
    try {
      // compileProgram derives the objective only when the caller did not pin one.
      const plan = compileProgram(source, spec);
      if (spec === undefined) {
        objectiveSource = "derived";
      }
      return { plan: verifyReactions(plan, plan.objective), objectiveSource };
    } catch (error) {
      throw new Error(`${PROGRAM_HINT} Cannot compile source: ${String(error)}`, { cause: error });
    }
  }
  if (spec === undefined) {
    throw new Error(PROGRAM_HINT);
  }
  return { plan: verifyReactions(raw, spec), objectiveSource };
}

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

export { json, jsonOrInlineObject, parseRunInputOption, required, resolveProgramData };
