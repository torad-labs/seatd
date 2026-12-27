import { isJsonRecord } from "./json-shape.ts";
import { err, ok, type Result } from "./result.ts";

const SEAT_KINDS = ["interactive", "worker"] as const;
const DEFAULT_SEAT_KIND: SeatKind = "interactive";
const MAX_SEAT_TAGS = 16;
const MAX_SEAT_TAG_VALUE_LENGTH = 128;
/** Matches `@seatd/protocol`'s serialized UTF-8 byte cap per seat so `list` stays within `MAX_FRAME_BYTES`. */
const MAX_SEAT_TAGS_BYTES = 256;

const UTF8_ENCODER = new TextEncoder();
const TAG_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/u;
const CONTROL_CHARACTER_PATTERN = /\p{Cc}/u;
const LONE_SURROGATE_PATTERN = /\p{Cs}/u;

type SeatKind = (typeof SEAT_KINDS)[number];

/** Normalized classification carried by a seat generation and persisted with its episode. */
interface SeatClassification {
  readonly kind: SeatKind;
  readonly isEphemeral: boolean;
  readonly tags: Readonly<Record<string, string>>;
}

function isSeatKind(value: string): value is SeatKind {
  return value === "interactive" || value === "worker";
}

function cloneTags(tags: Readonly<Record<string, string>> | undefined): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(tags ?? {}));
}

function parseSeatTags(value: unknown): Result<Readonly<Record<string, string>>, string> {
  if (!isJsonRecord(value)) {
    return err("tags must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > MAX_SEAT_TAGS) {
    return err(`tags holds ${entries.length} entries, more than ${MAX_SEAT_TAGS}`);
  }
  const tags = new Map<string, string>();
  for (const [key, entry] of entries) {
    if (!TAG_KEY_PATTERN.test(key)) {
      return err(`tag key ${JSON.stringify(key)} is invalid`);
    }
    if (typeof entry !== "string") {
      return err(`tag ${key} must be a string`);
    }
    const { length } = Array.from(entry);
    if (
      length < 1 ||
      length > MAX_SEAT_TAG_VALUE_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(entry) ||
      LONE_SURROGATE_PATTERN.test(entry)
    ) {
      return err(`tag ${key} has an invalid value`);
    }
    tags.set(key, entry);
  }
  const normalized = Object.fromEntries(tags);
  const { byteLength } = UTF8_ENCODER.encode(JSON.stringify(normalized));
  if (byteLength > MAX_SEAT_TAGS_BYTES) {
    return err(`tags serialize to ${byteLength} UTF-8 bytes, more than ${MAX_SEAT_TAGS_BYTES}`);
  }
  return ok(normalized);
}

function parseSeatKind(value: unknown): Result<SeatKind, string> {
  if (typeof value === "string" && isSeatKind(value)) {
    return ok(value);
  }
  return err('kind must be "interactive" or "worker"');
}

function classificationOf(input: {
  readonly kind?: SeatKind | undefined;
  readonly isEphemeral?: boolean | undefined;
  readonly tags?: Readonly<Record<string, string>> | undefined;
}): SeatClassification {
  return {
    kind: input.kind ?? DEFAULT_SEAT_KIND,
    isEphemeral: input.isEphemeral === true,
    tags: cloneTags(input.tags),
  };
}

export type { SeatClassification, SeatKind };
export {
  classificationOf,
  cloneTags,
  DEFAULT_SEAT_KIND,
  isSeatKind,
  MAX_SEAT_TAG_VALUE_LENGTH,
  MAX_SEAT_TAGS,
  MAX_SEAT_TAGS_BYTES,
  parseSeatKind,
  parseSeatTags,
  SEAT_KINDS,
};
