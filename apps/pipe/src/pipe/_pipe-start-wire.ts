/*
 * Objects with Claude Desktop's snake_case wire keys, which Biome's naming rule refuses as written keys, for the
 * `start_session` model tests (docs/architecture.md section 2.1).
 */

/** An object holding `entries`, whatever the case of their keys. */
function wireOf<Value>(entries: readonly (readonly [string, Value])[]): Record<string, Value> {
  return Object.fromEntries(entries);
}

export { wireOf };
