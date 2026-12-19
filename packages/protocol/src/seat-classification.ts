import { isJsonObjectValue, rawField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { type OrUnknown, stringOrUndefined } from "./result-field-readers.ts";

/**
 * First-class seat classification (`kind`, `ephemeral`, `tags`) carried on `spawn` and `pipeSpawn`,
 * persisted across restarts, and surfaced on `list`, `status`, and `seatInfo`.
 */
const SEAT_CLASSIFICATION_CAPABILITY = "seat-classification";
const SEAT_KINDS = ["interactive", "worker"] as const;
const DEFAULT_SEAT_KIND: SeatKind = "interactive";
const MAX_SEAT_TAGS = 32;
const MAX_SEAT_TAG_KEY_LENGTH = 64;
const MAX_SEAT_TAG_VALUE_LENGTH = 256;

const TAG_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/u;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;
const LONE_SURROGATE_PATTERN = /\p{Cs}/u;

type SeatKind = (typeof SEAT_KINDS)[number];

interface SeatClassification {
  readonly kind: SeatKind;
  readonly isEphemeral: boolean;
  readonly tags: Readonly<Record<string, string>>;
}

interface SeatClassificationInput {
  readonly kind?: SeatKind | undefined;
  readonly isEphemeral?: boolean | undefined;
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

interface SeatClassificationResult {
  readonly kind?: OrUnknown<SeatKind> | undefined;
  readonly isEphemeral?: boolean | undefined;
  readonly tags?: Readonly<Record<string, string>> | undefined;
}

function isSeatKind(value: string): value is SeatKind {
  return value === "interactive" || value === "worker";
}

function parseSeatKind(value: JsonValue | undefined): ParseResult<SeatKind | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value === "string" && isSeatKind(value)) {
    return ok(value);
  }
  return malformed('kind must be "interactive" or "worker"');
}

function parseSeatEphemeral(value: JsonValue | undefined): ParseResult<boolean | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (typeof value === "boolean") {
    return ok(value);
  }
  return malformed("ephemeral must be a boolean");
}

function parseSeatTagKey(key: string): ParseResult<string> {
  if (!TAG_KEY_PATTERN.test(key)) {
    return malformed(
      `tag key ${JSON.stringify(key)} is not 1 to ${MAX_SEAT_TAG_KEY_LENGTH} letters, digits, '.', '_', '-', ':' or '/'`,
    );
  }
  return ok(key);
}

function parseSeatTagValue(key: string, value: JsonValue | undefined): ParseResult<string> {
  if (typeof value !== "string") {
    return malformed(`tag ${key} must be a string`);
  }
  const { length } = Array.from(value);
  if (length < 1 || length > MAX_SEAT_TAG_VALUE_LENGTH) {
    return malformed(`tag ${key} must be 1 to ${MAX_SEAT_TAG_VALUE_LENGTH} characters`);
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    return malformed(`tag ${key} must not contain control characters`);
  }
  const surrogate = value.search(LONE_SURROGATE_PATTERN);
  if (surrogate !== -1) {
    return malformed(`tag ${key} holds a lone UTF-16 surrogate at index ${surrogate}`);
  }
  return ok(value);
}

/** Splits one `key=value` CLI flag on the first `=` and validates both halves. */
function parseSeatTagEntry(entry: string): ParseResult<readonly [string, string]> {
  const equals = entry.indexOf("=");
  if (equals < 1) {
    return malformed(`tag ${JSON.stringify(entry)} must be formatted as key=value`);
  }
  const key = parseSeatTagKey(entry.slice(0, equals));
  if (!key.ok) {
    return key;
  }
  const value = parseSeatTagValue(key.value, entry.slice(equals + 1));
  if (!value.ok) {
    return value;
  }
  return ok([key.value, value.value]);
}

/** Parses repeated `--tag key=value` CLI arguments; later entries for the same key override earlier ones. */
function parseSeatTagEntries(entries: readonly string[]): ParseResult<Readonly<Record<string, string>>> {
  const tags = new Map<string, string>();
  for (const entry of entries) {
    const parsed = parseSeatTagEntry(entry);
    if (!parsed.ok) {
      return parsed;
    }
    tags.set(parsed.value[0], parsed.value[1]);
    if (tags.size > MAX_SEAT_TAGS) {
      return malformed(`tags holds more than ${MAX_SEAT_TAGS} entries`);
    }
  }
  return ok(Object.fromEntries(tags));
}

function parseSeatTags(
  value: JsonValue | undefined,
): ParseResult<Readonly<Record<string, string>> | undefined> {
  if (value === undefined || value === null) {
    return ok(undefined);
  }
  if (!isJsonObjectValue(value)) {
    return malformed("tags must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_SEAT_TAGS) {
    return malformed(`tags holds ${entries.length} entries, more than ${MAX_SEAT_TAGS}`);
  }
  const tags = new Map<string, string>();
  for (const [rawKey, rawValue] of entries) {
    const key = parseSeatTagKey(rawKey);
    if (!key.ok) {
      return key;
    }
    const checked = parseSeatTagValue(key.value, rawValue);
    if (!checked.ok) {
      return checked;
    }
    tags.set(key.value, checked.value);
  }
  return ok(Object.fromEntries(tags));
}

/** Parses optional `kind`, `ephemeral`, and `tags` from a launch frame, omitting unset fields. */
function parseSeatClassification(args: JsonObject): ParseResult<SeatClassificationInput> {
  const kind = parseSeatKind(rawField(args, "kind"));
  if (!kind.ok) {
    return kind;
  }
  const isEphemeral = parseSeatEphemeral(rawField(args, "ephemeral"));
  if (!isEphemeral.ok) {
    return isEphemeral;
  }
  const tags = parseSeatTags(rawField(args, "tags"));
  if (!tags.ok) {
    return tags;
  }
  const result: { kind?: SeatKind; isEphemeral?: boolean; tags?: Readonly<Record<string, string>> } = {};
  if (kind.value !== undefined) {
    result.kind = kind.value;
  }
  if (isEphemeral.value !== undefined) {
    result.isEphemeral = isEphemeral.value;
  }
  if (tags.value !== undefined) {
    result.tags = tags.value;
  }
  return ok(result);
}

function readWireKind(result: JsonObject): ParseResult<OrUnknown<SeatKind> | undefined> {
  const raw = result.kind;
  if (raw === undefined || raw === null) {
    return ok(undefined);
  }
  if (typeof raw !== "string") {
    return malformed("reply kind must be a string");
  }
  const word = stringOrUndefined(result, "kind");
  if (word !== undefined && isSeatKind(word)) {
    return ok(word);
  }
  return ok("unknown");
}

/**
 * Reads appended `kind`, `ephemeral`, and `tags` fields from `list`, `status`, or `seatInfo`.
 * Absent or null fields stay omitted so replies from older daemons keep their exact parsed shape.
 */
function readSeatClassificationFields(result: JsonObject): ParseResult<SeatClassificationResult> {
  const kind = readWireKind(result);
  if (!kind.ok) {
    return kind;
  }
  const isEphemeral = parseSeatEphemeral(result.ephemeral);
  if (!isEphemeral.ok) {
    return isEphemeral;
  }
  const tags = parseSeatTags(result.tags);
  if (!tags.ok) {
    return tags;
  }
  const parsed: {
    kind?: OrUnknown<SeatKind>;
    isEphemeral?: boolean;
    tags?: Readonly<Record<string, string>>;
  } = {};
  if (kind.value !== undefined) {
    parsed.kind = kind.value;
  }
  if (isEphemeral.value !== undefined) {
    parsed.isEphemeral = isEphemeral.value;
  }
  if (tags.value !== undefined) {
    parsed.tags = tags.value;
  }
  return ok(parsed);
}

/** Serializes normalized classification fields for `list`, `status`, and `seatInfo` wire replies. */
function writeSeatClassificationFields(input: SeatClassificationInput): JsonObject {
  return {
    kind: input.kind ?? DEFAULT_SEAT_KIND,
    ephemeral: input.isEphemeral === true,
    tags: Object.fromEntries(Object.entries(input.tags ?? {})),
  };
}

/** Serializes only explicitly set classification fields for outbound launch requests. */
function seatClassificationArgumentsOf(input: SeatClassificationInput): JsonObject {
  let json: JsonObject = {};
  if (input.kind !== undefined) {
    json = { ...json, kind: input.kind };
  }
  if (input.isEphemeral !== undefined) {
    json = { ...json, ephemeral: input.isEphemeral };
  }
  if (input.tags !== undefined) {
    json = { ...json, tags: Object.fromEntries(Object.entries(input.tags)) };
  }
  return json;
}

/** Serializes present classification result fields for CLI `--json` passthrough without inventing missing ones. */
function classificationWireOf(result: SeatClassificationResult): JsonObject {
  let json: JsonObject = {};
  if (result.kind !== undefined) {
    json = { ...json, kind: result.kind };
  }
  if (result.isEphemeral !== undefined) {
    json = { ...json, ephemeral: result.isEphemeral };
  }
  if (result.tags !== undefined) {
    json = { ...json, tags: Object.fromEntries(Object.entries(result.tags)) };
  }
  return json;
}

export type { SeatClassification, SeatClassificationInput, SeatClassificationResult, SeatKind };
export {
  classificationWireOf,
  DEFAULT_SEAT_KIND,
  isSeatKind,
  MAX_SEAT_TAG_KEY_LENGTH,
  MAX_SEAT_TAG_VALUE_LENGTH,
  MAX_SEAT_TAGS,
  parseSeatClassification,
  parseSeatEphemeral,
  parseSeatKind,
  parseSeatTagEntries,
  parseSeatTagEntry,
  parseSeatTags,
  parseSeatTagValue,
  readSeatClassificationFields,
  SEAT_CLASSIFICATION_CAPABILITY,
  SEAT_KINDS,
  seatClassificationArgumentsOf,
  writeSeatClassificationFields,
};
