import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { Fields } from "@seatd/workflow/reactions";

const MAX_FIELD_DEPTH = 16;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function digest(value: unknown): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(value), "hex");
}

function isSafeFieldKey(key: string): boolean {
  return key.length > 0 && !FORBIDDEN_KEYS.has(key) && !Object.hasOwn(Object.prototype, key);
}

function isStateFieldValue(value: unknown, depth = 0): value is Fields[string] {
  if (depth > MAX_FIELD_DEPTH) {
    return false;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every((entry) => isStateFieldValue(entry, depth + 1));
  }
  return (
    isObject(value) &&
    Object.entries(value).every(([key, entry]) => isSafeFieldKey(key) && isStateFieldValue(entry, depth + 1))
  );
}

export { digest, isSafeFieldKey, isStateFieldValue };
