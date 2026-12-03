/*
 * The JSON shapes every `seatd-pipe --acp` file speaks in: wire records are read as these and narrowed by
 * `acp-json.policy.ts`.
 */

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonRecord;
interface JsonRecord {
  readonly [key: string]: JsonValue | undefined;
}

export type { JsonRecord, JsonValue };
