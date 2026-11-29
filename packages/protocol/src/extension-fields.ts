import type { JsonObject } from "./json-value.types.ts";

/**
 * A reply with the extensions' fields appended after the core's keys, in the order they answered
 * (17-evaluation-layer.md section 6.3), so the core's keys keep their places whatever an extension adds.
 */
export function withExtensionFields(
  base: JsonObject,
  fields: readonly (readonly [key: string, value: string])[],
): JsonObject {
  // A field never replaces a core key, and entries keep a key such as __proto__ a key.
  const appended = fields.filter(([key]) => !Object.hasOwn(base, key));
  return { ...base, ...Object.fromEntries(appended) };
}
