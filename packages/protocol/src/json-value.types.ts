/** Any value JSON can carry. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject;

/** A JSON object, as a frame is before it is encoded. */
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
