import { isWriteEncoding, type WriteEncoding } from "./capabilities.ts";
import {
  argumentsOf,
  isTrueField,
  optionalStringField,
  rawField,
  requireStringField,
} from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import type { SeatArguments } from "./verbs-seat-or-nothing.ts";
import { EPISODE_LABEL_KEY, parseLabelValue } from "./verbs-spawn-labels.ts";

/** Grid values straight off the wire. The one validator that checks them lives in the daemon. */
export interface RawGridArguments {
  readonly cols: JsonValue | undefined;
  readonly rows: JsonValue | undefined;
}

export interface WriteArguments {
  readonly seat: string;
  /** The wire's `bytes`. How to read it depends on `encoding`. */
  readonly bytes: string;
  /** The wire's `enc`. Absent means the body is UTF-8 text. */
  readonly encoding: WriteEncoding | undefined;
}

export interface SubmitArguments {
  readonly seat: string;
  readonly text: string;
}

export interface ReadScreenArguments {
  readonly seat: string;
  readonly sinceHash: string | undefined;
}

export interface ResizeArguments {
  readonly seat: string;
  /** Only a real boolean `true` selects the viewport arm (`server/Dispatch.kt:1178`). */
  readonly isViewportResize: boolean;
  readonly grid: RawGridArguments;
}

export interface SignalArguments {
  readonly seat: string;
  readonly sig: string;
}

export interface KillArguments extends SeatArguments {
  /**
   * When sent, the kill stops the seat only if its current generation was spawned under exactly this
   * label, and otherwise answers as a seat gone (docs/agent-integration.md section 3.2). Absent is the plain kill.
   */
  readonly episodeLabel: string | undefined;
}

export function parseWrite(args: JsonObject | undefined): ParseResult<WriteArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const bytes = requireStringField(present, "bytes");
  if (!bytes.ok) {
    return bytes;
  }
  const encoding = optionalStringField(present, "enc");
  if (encoding !== undefined && !isWriteEncoding(encoding)) {
    return malformed(`unsupported write encoding: ${encoding}`);
  }
  return ok({ seat: seat.value, bytes: bytes.value, encoding });
}

export function parseSubmit(args: JsonObject | undefined): ParseResult<SubmitArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const text = requireStringField(present, "text");
  if (!text.ok) {
    return text;
  }
  return ok({ seat: seat.value, text: text.value });
}

export function parseReadScreen(args: JsonObject | undefined): ParseResult<ReadScreenArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  return ok({ seat: seat.value, sinceHash: optionalStringField(present, "sinceHash") });
}

export function parseResize(args: JsonObject | undefined): ParseResult<ResizeArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  return ok({
    seat: seat.value,
    isViewportResize: isTrueField(present, "viewport"),
    grid: { cols: rawField(present, "cols"), rows: rawField(present, "rows") },
  });
}

export function parseSignal(args: JsonObject | undefined): ParseResult<SignalArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const sig = requireStringField(present, "sig");
  if (!sig.ok) {
    return sig;
  }
  return ok({ seat: seat.value, sig: sig.value });
}

/**
 * `kill`'s seat, and its `episodeLabel` when one is sent. A label that is present must be a label
 * value as `labels` holds one, a string of 1 to 1024 characters, so a spawn's label and a kill's agree
 * on what a label is. Any other value is refused, `null` included: a kill that meant to be checked
 * and lost its label must never become the plain kill.
 */
export function parseKill(args: JsonObject | undefined): ParseResult<KillArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const sent = rawField(present, EPISODE_LABEL_KEY);
  if (sent === undefined) {
    return ok({ seat: seat.value, episodeLabel: undefined });
  }
  const episodeLabel = parseLabelValue(EPISODE_LABEL_KEY, sent);
  if (!episodeLabel.ok) {
    return episodeLabel;
  }
  return ok({ seat: seat.value, episodeLabel: episodeLabel.value });
}
