import { EVENT_FRAME_TYPE, SEAT_EVENT_KIND } from "./event-kinds.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import type { SeatSilenceMessage } from "./messages.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";

/*
 * A subscriber's silence watch (`subscribe` with `silentForMs`, behind `silent-for`): once the seat has printed
 * nothing for `silentForMs`, the daemon sends the subscriber a `silent` event with what it knows of the seat's
 * processes, and a `resumed` event when the seat prints again. A seat that is still running a hung subprocess keeps
 * its leader alive, so its assessed activity stays `working`; silence is what tells it from a slow build that prints.
 */

function isCount(value: JsonValue | undefined): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function nullableCount(frame: JsonObject, key: string): ParseResult<number | null | undefined> {
  const value = frame[key];
  if (value === undefined || value === null || isCount(value)) {
    return ok(value);
  }
  return malformed(`${String(frame.event)} ${key} is not a count or null`);
}

/** Offered behind this capability: `subscribe`'s `silentForMs` and the `silent` and `resumed` events it sends. */
export const SILENT_FOR_CAPABILITY = "silent-for";
export const SILENT_FOR_CAPABILITY_PLACE = 55;

/** A second is the shortest silence worth a timer; a timer cannot wait longer than the largest delay it takes. */
export const MIN_SILENT_FOR_MS = 1000;
export const MAX_SILENT_FOR_MS = 2_147_483_647;

/** `silentForMs` is absent, or a whole number of milliseconds within the bounds; `null` is not one. */
export function parseSilentForMs(
  value: JsonValue | undefined,
  verb: string,
): ParseResult<number | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < MIN_SILENT_FOR_MS ||
    value > MAX_SILENT_FOR_MS
  ) {
    return malformed(
      `${verb} silentForMs must be a whole number from ${MIN_SILENT_FOR_MS} to ${MAX_SILENT_FOR_MS}`,
    );
  }
  return ok(value);
}

export interface SilenceFrameInput {
  readonly kind: "silent" | "resumed";
  readonly seat: string;
  /** How long the seat had printed nothing, in milliseconds, when the event was sent. */
  readonly silentForMs: number;
  /** When the seat last printed, epoch milliseconds; null when it has printed nothing since its screen opened. */
  readonly lastOutputAt: number | null;
  /** A `silent` event's process evidence, as `status` reports it; null when the daemon has no sample. */
  readonly processCount?: number | null;
  readonly cpuDeltaTicks?: number | null;
}

export function buildSilenceEventFrame(input: SilenceFrameInput): JsonObject {
  const frame: JsonObject = {
    type: EVENT_FRAME_TYPE,
    event: SEAT_EVENT_KIND[input.kind],
    seat: input.seat,
    silentForMs: input.silentForMs,
    lastOutputAt: input.lastOutputAt,
  };
  if (input.kind === "resumed") {
    return frame;
  }
  return { ...frame, processCount: input.processCount ?? null, cpuDeltaTicks: input.cpuDeltaTicks ?? null };
}

/** Reads a `silent` or `resumed` event. A field present with a wrong type is a malformed frame. */
export function readSilenceEvent(
  frame: JsonObject,
  options: { readonly seat: string; readonly kind: "silent" | "resumed" },
): ParseResult<SeatSilenceMessage> {
  const { seat, kind } = options;
  const { silentForMs, lastOutputAt } = frame;
  if (!isCount(silentForMs)) {
    return malformed(`${kind} event has no silentForMs`);
  }
  if (lastOutputAt !== null && !isCount(lastOutputAt)) {
    return malformed(`${kind} event lastOutputAt is not a time or null`);
  }
  const processCount = nullableCount(frame, "processCount");
  if (!processCount.ok) {
    return processCount;
  }
  const cpuDeltaTicks = nullableCount(frame, "cpuDeltaTicks");
  if (!cpuDeltaTicks.ok) {
    return cpuDeltaTicks;
  }
  let message: SeatSilenceMessage = { kind, seat, silentForMs, lastOutputAt };
  if (processCount.value !== undefined) {
    message = { ...message, processCount: processCount.value };
  }
  if (cpuDeltaTicks.value !== undefined) {
    message = { ...message, cpuDeltaTicks: cpuDeltaTicks.value };
  }
  return ok(message);
}
