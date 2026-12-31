import { argumentsOf, isJsonObjectValue } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseSilentForMs } from "./seat-silence.ts";
import type { RawGridArguments } from "./verbs-seat-input.ts";

/** Offered behind this capability: `subscribe`'s `events` server-side event filter. */
const SUBSCRIBE_FILTER_CAPABILITY = "subscribe-filter";
const SUBSCRIBE_FILTER_CAPABILITY_PLACE = 64;

const SEAT_SUBSCRIBE_FILTER_EVENTS = [
  "output",
  "screen-hash-change",
  "exit",
  "exited",
  "activity",
  "idle",
  "waiting",
  "working",
  "dead",
  "silent",
  "resumed",
] as const;

type SeatSubscribeFilterEvent = (typeof SEAT_SUBSCRIBE_FILTER_EVENTS)[number];

const SEAT_SUBSCRIBE_EVENT_SET: ReadonlySet<JsonValue> = new Set<JsonValue>(SEAT_SUBSCRIBE_FILTER_EVENTS);
const SEAT_SUBSCRIBE_EVENT_LIST: string = SEAT_SUBSCRIBE_FILTER_EVENTS.join(", ");

function isSeatSubscribeFilterEvent(value: JsonValue): value is SeatSubscribeFilterEvent {
  return SEAT_SUBSCRIBE_EVENT_SET.has(value);
}

function parseSeatSubscribeEvents(
  value: JsonValue | undefined,
  what: string,
): ParseResult<readonly SeatSubscribeFilterEvent[] | undefined> {
  if (value === undefined) {
    return ok(undefined);
  }
  if (!Array.isArray(value) || value.length === 0) {
    return malformed(`${what} events must be a non-empty list of ${SEAT_SUBSCRIBE_EVENT_LIST}`);
  }
  const events: SeatSubscribeFilterEvent[] = [];
  for (const kind of value) {
    if (!isSeatSubscribeFilterEvent(kind)) {
      return malformed(
        `${what} events names ${JSON.stringify(kind)}, not one of ${SEAT_SUBSCRIBE_EVENT_LIST}`,
      );
    }
    if (events.includes(kind)) {
      return malformed(`${what} events names ${kind} twice`);
    }
    events.push(kind);
  }
  return ok(events);
}

/**
 * `subscribe` and `attach` are answered at the socket layer, which names the missing argument its
 * own way (`server/SocketServer.kt:1216,1437`).
 */
function requireStreamSeat(args: JsonObject | undefined, verb: string): ParseResult<string> {
  const { seat } = argumentsOf(args);
  if (typeof seat !== "string") {
    return malformed(`${verb} requires seat arg`);
  }
  return ok(seat);
}

interface SubscribeArguments {
  readonly shouldWatchActivity?: boolean;
  readonly seat: string;
  /** Include episode details and deliver a retained exit after the ack (exit-detail). */
  readonly isExitDetailed: boolean;
  /** Start the quiet timer for silent and resumed notifications (silent-for). */
  readonly silentForMs?: number | undefined;
  readonly events?: readonly SeatSubscribeFilterEvent[] | undefined;
}

interface AttachArguments {
  readonly seat: string;
  /** A writable raw terminal receives and answers the program's own queries. */
  readonly shouldAnswerTerminalQueries?: boolean;
  /** `inputModes: true` opts this frontend into generated canonical input-mode checkpoints. */
  readonly shouldRestoreInputModes: boolean;
  /** Present selects viewport mode, and its grid is then checked against the viewport tier. */
  readonly viewport: RawGridArguments | undefined;
}

/**
 * A `viewport` that is present but not an object still asks for viewport mode, and its absent
 * axes then fail the grid validator with the same reason a missing one would
 * (`server/SocketServer.kt:515-518`).
 */
function parseViewportStream(args: JsonObject | undefined, verb: string): ParseResult<AttachArguments> {
  const seat = requireStreamSeat(args, verb);
  if (!seat.ok) {
    return seat;
  }
  const { inputModes } = argumentsOf(args);
  if (inputModes !== undefined && typeof inputModes !== "boolean") {
    return malformed(`${verb} inputModes must be a boolean`);
  }
  const shouldRestoreInputModes = inputModes === true;
  const { terminalReplies } = argumentsOf(args);
  if (terminalReplies !== undefined && typeof terminalReplies !== "boolean") {
    return malformed(`${verb} terminalReplies must be a boolean`);
  }
  const { viewport } = argumentsOf(args);
  if (viewport === undefined || viewport === null) {
    return ok({
      seat: seat.value,
      shouldRestoreInputModes,
      viewport: undefined,
      ...(terminalReplies === true && { shouldAnswerTerminalQueries: true }),
    });
  }
  let grid: RawGridArguments = { cols: undefined, rows: undefined };
  if (isJsonObjectValue(viewport)) {
    grid = { cols: viewport.cols, rows: viewport.rows };
  }
  return ok({ seat: seat.value, shouldRestoreInputModes, viewport: grid });
}

function parseAttach(args: JsonObject | undefined): ParseResult<AttachArguments> {
  return parseViewportStream(args, "attach");
}

/** `exitDetail` is a boolean when present, and `null` is not one. */
function parseSubscribe(args: JsonObject | undefined): ParseResult<SubscribeArguments> {
  const seat = requireStreamSeat(args, "subscribe");
  if (!seat.ok) {
    return seat;
  }
  const { exitDetail } = argumentsOf(args);
  if (exitDetail !== undefined && typeof exitDetail !== "boolean") {
    return malformed("subscribe exitDetail must be a boolean");
  }
  const silentForMs = parseSilentForMs(argumentsOf(args).silentForMs, "subscribe");
  if (!silentForMs.ok) {
    return silentForMs;
  }
  const { activity } = argumentsOf(args);
  if (activity !== undefined && typeof activity !== "boolean") {
    return malformed("subscribe activity must be a boolean");
  }
  const events = parseSeatSubscribeEvents(argumentsOf(args).events, "subscribe");
  if (!events.ok) {
    return events;
  }
  return ok({
    seat: seat.value,
    isExitDetailed: exitDetail === true,
    ...(activity === true && { shouldWatchActivity: true }),
    ...(silentForMs.value !== undefined && { silentForMs: silentForMs.value }),
    ...(events.value !== undefined && { events: events.value }),
  });
}

export type { AttachArguments, SeatSubscribeFilterEvent, SubscribeArguments };
export {
  parseAttach,
  parseSeatSubscribeEvents,
  parseSubscribe,
  parseViewportStream,
  SEAT_SUBSCRIBE_FILTER_EVENTS,
  SUBSCRIBE_FILTER_CAPABILITY,
  SUBSCRIBE_FILTER_CAPABILITY_PLACE,
};
