import { err, ok, type Result } from "./result.ts";
import { parseSeatId } from "./seat-id.ts";

declare const seatNameBrand: unique symbol;

const C0_CONTROL_END = 0x1f;
const DELETE_CODE = 0x7f;
const C1_CONTROL_START = 0x80;
const C1_CONTROL_END = 0x9f;
const COLON_CODE = 0x3a;

/**
 * A UTF-16 surrogate that is not half of a pair. In `u` mode a pair reads as one code point past the
 * BMP, so only a lone half matches, and `search` answers its UTF-16 index.
 */
const LONE_SURROGATE_PATTERN = /\p{Cs}/u;

const utf8 = new TextEncoder();

function isForbiddenCode(code: number): boolean {
  return (
    code <= C0_CONTROL_END ||
    code === DELETE_CODE ||
    code === COLON_CODE ||
    (code >= C1_CONTROL_START && code <= C1_CONTROL_END)
  );
}

function isSeatName(raw: string): raw is SeatName {
  if (raw.length === 0) {
    return false;
  }
  for (let index = 0; index < raw.length; index += 1) {
    if (isForbiddenCode(raw.charCodeAt(index))) {
      return false;
    }
  }
  return true;
}

/** A seat's name, checked against the canonical label rules. Only `parseSeatName` makes one. */
export type SeatName = string & { readonly [seatNameBrand]: "SeatName" };

export type SeatNameFailure =
  | { readonly kind: "empty" }
  /** A colon, a C0 control, DEL or a C1 control, at this UTF-16 index. */
  | { readonly kind: "forbiddenCharacter"; readonly index: number };

/**
 * The canonical label rules: not empty, no `:` (the attach principal's separator), no control
 * characters. Checked per UTF-16 code unit, as the legacy does (`server/auth/Auth.kt:61-76`).
 */
export function parseSeatName(raw: string): Result<SeatName, SeatNameFailure> {
  if (isSeatName(raw)) {
    return ok(raw);
  }
  if (raw.length === 0) {
    return err({ kind: "empty" });
  }
  const index = raw.split("").findIndex((unit) => isForbiddenCode(unit.charCodeAt(0)));
  return err({ kind: "forbiddenCharacter", index });
}

/**
 * The most UTF-8 bytes a new seat's name may take (docs/agent-integration.md section 5). It bounds making a seat,
 * by a spawn, a start or a declaration, never addressing one, so a verb naming a longer seat finds none
 * rather than being refused for its spelling. Every seat name in use is far shorter, and at this bound
 * a per-seat file named after the seat, the name percent-encoded at up to three bytes per byte, stays under a
 * file name's 255 bytes.
 */
export const SEAT_NAME_MAX_BYTES = 64;

/**
 * Why a name may not be given to a new seat (docs/agent-integration.md section 5). Each rule bounds making a seat,
 * never addressing one, as `SEAT_NAME_MAX_BYTES` does.
 */
export type NewSeatNameRefusal =
  /** Longer than `SEAT_NAME_MAX_BYTES` in UTF-8. */
  | { readonly kind: "tooLong"; readonly bytes: number }
  /**
   * Within `SEAT_NAME_MAX_BYTES`, and longer than its root leaves a seat's inbox socket room for: `longest` is what
   * the host's socket path limit leaves after `<root>/inbox/` and `.sock` (docs/harness-profiles.md). Nothing is renamed or
   * hashed, since clients build the path themselves.
   */
  | { readonly kind: "pastInboxSocket"; readonly bytes: number; readonly longest: number }
  /**
   * An unpaired UTF-16 surrogate at this index. A process's environment carries U+FFFD in its place, and
   * the store reads it back as three of them, so the seat would answer to another name than the one it
   * was made under.
   */
  | { readonly kind: "loneSurrogate"; readonly index: number }
  /** Contains `/` or is `.` / `..`, which would escape `<root>/inbox/<name>.sock`. */
  | { readonly kind: "pathTraversal" }
  /** Reserved `seat_<n>` spelling, which addresses an episode by id rather than naming a seat. */
  | { readonly kind: "reservedSeatId" };

/**
 * The name's length in UTF-8, as a seat's environment and its readers' files carry it. A lone surrogate
 * counts as the three bytes of U+FFFD, which UTF-8 carries in its place.
 */
export function seatNameByteLength(name: string): number {
  return utf8.encode(name).byteLength;
}

/**
 * Why `name` may not be a new seat's, or nothing when it may. The length is checked first, against 64 bytes and
 * against `longest`, the most the daemon's root leaves its inbox socket; absent, 64 alone bounds it.
 */
export function newSeatNameRefusal(
  name: SeatName,
  longest: number = SEAT_NAME_MAX_BYTES,
): NewSeatNameRefusal | undefined {
  const bytes = seatNameByteLength(name);
  if (bytes > SEAT_NAME_MAX_BYTES) {
    return { kind: "tooLong", bytes };
  }
  if (bytes > longest) {
    return { kind: "pastInboxSocket", bytes, longest };
  }
  const index = name.search(LONE_SURROGATE_PATTERN);
  if (index !== -1) {
    return { kind: "loneSurrogate", index };
  }
  if (name.includes("/") || name === "." || name === "..") {
    return { kind: "pathTraversal" };
  }
  if (parseSeatId(name) !== undefined) {
    return { kind: "reservedSeatId" };
  }
  return undefined;
}

/** Why a new seat's name was refused, counted or placed rather than echoed, since it may be long. */
export function newSeatNameRefusalReason(refusal: NewSeatNameRefusal): string {
  switch (refusal.kind) {
    case "tooLong":
      return `seat name is ${refusal.bytes} bytes, longer than the ${SEAT_NAME_MAX_BYTES} a seat may have`;
    case "pastInboxSocket":
      return `seat name is ${refusal.bytes} bytes, and its inbox socket would pass this host's socket path limit under this root: the longest name that fits is ${refusal.longest} bytes`;
    case "loneSurrogate":
      return `seat name holds a lone UTF-16 surrogate at index ${refusal.index}, which a seat's environment cannot carry`;
    case "pathTraversal":
      return "seat name may not contain '/' or be '.' or '..'";
    case "reservedSeatId":
      return "seat name may not take the 'seat_<n>' form reserved for seat ids";
    default: {
      const unreachable: never = refusal;
      throw new Error(`unhandled seat name refusal: ${JSON.stringify(unreachable)}`);
    }
  }
}
