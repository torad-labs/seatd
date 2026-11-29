/**
 * Any value JSON can carry: a terminal's tag, which the holder keeps and hands back without reading it. The same
 * shape as `@seatd/protocol`'s `JsonValue`, so the two interchange, declared here because the kernel imports
 * nothing outside itself.
 */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;

/** A JSON object. */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
