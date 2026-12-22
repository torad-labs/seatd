import { argumentsOf, isJsonObjectValue, rawField } from "./field-readers.ts";
import type { JsonObject } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import { parseSilentForMs } from "./seat-silence.ts";
import type { RawGridArguments } from "./verbs-seat-input.ts";

/**
 * `subscribe` and `attach` are answered at the socket layer, which names the missing argument its
 * own way (`server/SocketServer.kt:1216,1437`).
 */
function requireStreamSeat(args: JsonObject | undefined, verb: string): ParseResult<string> {
  const seat = rawField(argumentsOf(args), "seat");
  if (typeof seat !== "string") {
    return malformed(`${verb} requires seat arg`);
  }
  return ok(seat);
}

export interface SubscribeArguments {
  readonly shouldWatchActivity?: boolean;
  readonly seat: string;
  /**
   * `exitDetail: true`, behind `exit-detail`: the exit event names how the episode ended, its pid
   * and labels, and the seat's retained exit follows the ack (17-evaluation-layer.md section 4).
   */
  readonly isExitDetailed: boolean;
  /**
   * `silentForMs`, behind `silent-for`: the subscriber is sent `silent` once the seat has printed nothing for this
   * long, and `resumed` when it prints again (seat-silence.ts).
   */
  readonly silentForMs?: number | undefined;
}

export interface AttachArguments {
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
export function parseViewportStream(
  args: JsonObject | undefined,
  verb: string,
): ParseResult<AttachArguments> {
  const seat = requireStreamSeat(args, verb);
  if (!seat.ok) {
    return seat;
  }
  const inputModes = rawField(argumentsOf(args), "inputModes");
  if (inputModes !== undefined && typeof inputModes !== "boolean") {
    return malformed(`${verb} inputModes must be a boolean`);
  }
  const shouldRestoreInputModes = inputModes === true;
  const terminalReplies = rawField(argumentsOf(args), "terminalReplies");
  if (terminalReplies !== undefined && typeof terminalReplies !== "boolean") {
    return malformed(`${verb} terminalReplies must be a boolean`);
  }
  const viewport = rawField(argumentsOf(args), "viewport");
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
    grid = { cols: rawField(viewport, "cols"), rows: rawField(viewport, "rows") };
  }
  return ok({ seat: seat.value, shouldRestoreInputModes, viewport: grid });
}

export function parseAttach(args: JsonObject | undefined): ParseResult<AttachArguments> {
  return parseViewportStream(args, "attach");
}

/** `exitDetail` is a boolean when present, and `null` is not one. */
export function parseSubscribe(args: JsonObject | undefined): ParseResult<SubscribeArguments> {
  const seat = requireStreamSeat(args, "subscribe");
  if (!seat.ok) {
    return seat;
  }
  const exitDetail = rawField(argumentsOf(args), "exitDetail");
  if (exitDetail !== undefined && typeof exitDetail !== "boolean") {
    return malformed("subscribe exitDetail must be a boolean");
  }
  const silentForMs = parseSilentForMs(rawField(argumentsOf(args), "silentForMs"), "subscribe");
  if (!silentForMs.ok) {
    return silentForMs;
  }
  const activity = rawField(argumentsOf(args), "activity");
  if (activity !== undefined && typeof activity !== "boolean") {
    return malformed("subscribe activity must be a boolean");
  }
  return ok({
    seat: seat.value,
    isExitDetailed: exitDetail === true,
    ...(activity === true && { shouldWatchActivity: true }),
    ...(silentForMs.value !== undefined && { silentForMs: silentForMs.value }),
  });
}
