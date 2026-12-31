import type { StateValue } from "./expr.types.ts";
import { isRecord, json } from "./schema.policy.ts";

const TOKEN: RegExp = /^[a-zA-Z][a-zA-Z0-9_.-]{0,127}$/u;
const MAX_RECORD_KEY_LENGTH = 256;
const BLOCKED_RECORD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_KEYS = 64;
const MAX_DEPTH = 8;
const MAX_ARRAY = 256;
const MAX_EXPR_DEPTH = 32;

function isToken(value: unknown): value is string {
  return (
    typeof value === "string" &&
    TOKEN.test(value) &&
    !BLOCKED_RECORD_KEYS.has(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function isRecordKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= MAX_RECORD_KEY_LENGTH &&
    !value.includes("\0") &&
    !BLOCKED_RECORD_KEYS.has(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function checkStateValue(value: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) {
    return false;
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.length <= MAX_ARRAY && value.every((entry) => checkStateValue(entry, depth + 1));
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    return (
      keys.length <= MAX_KEYS &&
      keys.every((key) => isRecordKey(key) && checkStateValue(value[key], depth + 1))
    );
  }
  return false;
}

function isStateValue(value: unknown): value is StateValue {
  return json(value, new Set()) && checkStateValue(value, 0);
}

export {
  BLOCKED_RECORD_KEYS,
  isRecordKey,
  isStateValue,
  isToken,
  MAX_ARRAY,
  MAX_DEPTH,
  MAX_EXPR_DEPTH,
  MAX_KEYS,
  TOKEN,
};
