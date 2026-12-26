import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import type { Fields } from "@seatd/workflow/reactions";

const MAX_FIELD_DEPTH = 16;

function digest(value: unknown): string {
  return Bun.CryptoHasher.hash("sha256", JSON.stringify(value), "hex");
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
  return isObject(value) && Object.values(value).every((entry) => isStateFieldValue(entry, depth + 1));
}

export { digest, isStateFieldValue };
