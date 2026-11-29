import { MAX_OBSERVER_QUEUE_BYTES, MAX_OBSERVER_QUEUE_FRAMES } from "@seatd/protocol/limits";
import { sgrFor } from "@seatd/screen-engine/terminal-style";
import type { SeatEvent } from "#features/events/event.types.ts";
import type { ActiveStream, ConnectionContext } from "./connection-context.types.ts";
import { enqueueStreamFrames, flush } from "./outbound-queue.service.ts";
import { encodeOutputFrames } from "./output-frames.policy.ts";

const ESCAPE = 0x1b;
const CANCEL = 0x18;
const SUBSTITUTE = 0x1a;
const BELL = 0x07;
const STRING_TERMINATOR = 0x5c;
const STRING_TERMINATOR_C1 = 0x9c;
const CSI_INTRODUCER = 0x5b;
const OSC_INTRODUCER = 0x5d;
const DCS_INTRODUCER = 0x50;
const SOS_INTRODUCER = 0x58;
const PM_INTRODUCER = 0x5e;
const APC_INTRODUCER = 0x5f;
const ESC_INTERMEDIATE_MIN = 0x20;
const ESC_INTERMEDIATE_MAX = 0x2f;
const UTF8_CONTINUATION_MIN = 0x80;
const UTF8_CONTINUATION_MAX = 0xbf;
const UTF8_TWO_BYTE_MIN = 0xc2;
const UTF8_TWO_BYTE_MAX = 0xdf;
const UTF8_TWO_BYTES = 2;
const UTF8_THREE_BYTE_MIN = 0xe0;
const UTF8_THREE_BYTE_MAX = 0xef;
const UTF8_THREE_BYTES = 3;
const UTF8_FOUR_BYTE_MIN = 0xf0;
const UTF8_FOUR_BYTE_MAX = 0xf4;
const UTF8_FOUR_BYTES = 4;
const CSI_FINAL_MIN = 0x40;
const CSI_FINAL_MAX = 0x7e;
const CONTROL_SEQUENCE = `${String.fromCharCode(ESCAPE)}[`;
const CANCEL_SEQUENCE = String.fromCharCode(CANCEL);
const ALTERNATE_SCREEN_ON = `${CONTROL_SEQUENCE}?1049h`;
const ALTERNATE_SCREEN_OFF = `${CONTROL_SEQUENCE}?1049l`;
const CLEAR_SCREEN = `${CONTROL_SEQUENCE}2J${CONTROL_SEQUENCE}H`;
const decoder = new TextDecoder();

type ParserState = "plain" | "escape" | "csi" | "osc" | "dcs" | "stringEscape";
type StringState = Extract<ParserState, "osc" | "dcs">;

interface TerminalParser {
  state: ParserState;
  stringState: StringState;
  start: number;
}

function isCancelled(byte: number): boolean {
  return byte === CANCEL || byte === SUBSTITUTE;
}

function isCsiFinal(byte: number): boolean {
  return byte >= CSI_FINAL_MIN && byte <= CSI_FINAL_MAX;
}

function advancePlain(parser: TerminalParser, byte: number, index: number): void {
  if (byte === ESCAPE) {
    parser.state = "escape";
    parser.start = index;
  }
}

function advanceEscape(parser: TerminalParser, byte: number, index: number): void {
  if (byte === CSI_INTRODUCER) {
    parser.state = "csi";
  } else if (byte === OSC_INTRODUCER) {
    parser.state = "osc";
    parser.stringState = "osc";
  } else if (
    byte === DCS_INTRODUCER ||
    byte === SOS_INTRODUCER ||
    byte === PM_INTRODUCER ||
    byte === APC_INTRODUCER
  ) {
    parser.state = "dcs";
    parser.stringState = "dcs";
  } else if (byte === ESCAPE) {
    parser.start = index;
  } else if (byte < ESC_INTERMEDIATE_MIN || byte > ESC_INTERMEDIATE_MAX) {
    parser.state = "plain";
  }
}

function advanceCsi(parser: TerminalParser, byte: number, index: number): void {
  if (byte === ESCAPE) {
    parser.state = "escape";
    parser.start = index;
  } else if (isCancelled(byte) || isCsiFinal(byte)) {
    parser.state = "plain";
  }
}

function advanceStringEscape(parser: TerminalParser, byte: number): void {
  if (byte === STRING_TERMINATOR) {
    parser.state = "plain";
  } else if (byte !== ESCAPE) {
    parser.state = parser.stringState;
  }
}

function advanceString(parser: TerminalParser, byte: number): void {
  if ((parser.state === "osc" && byte === BELL) || isCancelled(byte) || byte === STRING_TERMINATOR_C1) {
    parser.state = "plain";
  } else if (byte === ESCAPE) {
    parser.state = "stringEscape";
  }
}

function advanceParser(parser: TerminalParser, byte: number, index: number): void {
  switch (parser.state) {
    case "plain":
      advancePlain(parser, byte, index);
      return;
    case "escape":
      advanceEscape(parser, byte, index);
      return;
    case "csi":
      advanceCsi(parser, byte, index);
      return;
    case "stringEscape":
      advanceStringEscape(parser, byte);
      return;
    case "osc":
    case "dcs":
      advanceString(parser, byte);
      return;
    default: {
      const unreachable: never = parser.state;
      throw new Error(`unreachable terminal parser state ${unreachable}`);
    }
  }
}

function utf8ByteLength(byte: number | undefined): 0 | 2 | 3 | 4 {
  if (byte === undefined) {
    return 0;
  }
  if (byte >= UTF8_TWO_BYTE_MIN && byte <= UTF8_TWO_BYTE_MAX) {
    return UTF8_TWO_BYTES;
  }
  if (byte >= UTF8_THREE_BYTE_MIN && byte <= UTF8_THREE_BYTE_MAX) {
    return UTF8_THREE_BYTES;
  }
  if (byte >= UTF8_FOUR_BYTE_MIN && byte <= UTF8_FOUR_BYTE_MAX) {
    return UTF8_FOUR_BYTES;
  }
  return 0;
}

function incompleteUtf8Suffix(bytes: Uint8Array): Uint8Array {
  let index = bytes.length;
  while (
    index > 0 &&
    (bytes[index - 1] ?? 0) >= UTF8_CONTINUATION_MIN &&
    (bytes[index - 1] ?? 0) <= UTF8_CONTINUATION_MAX
  ) {
    index -= 1;
  }
  const byteLength = utf8ByteLength(bytes[index - 1]);
  if (byteLength > 0 && bytes.length - (index - 1) < byteLength) {
    return bytes.subarray(index - 1);
  }
  return bytes.subarray(bytes.length);
}

/** The one parser suffix a checkpointed raw client must receive before it reads live terminal bytes. */
function unfinishedTerminalSuffix(bytes: Uint8Array): Uint8Array {
  const parser: TerminalParser = { state: "plain", stringState: "osc", start: bytes.length };
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index] ?? 0;
    const characterBytes = utf8ByteLength(byte);
    if (characterBytes > 0) {
      // UTF-8 continuation bytes are text, never C1 controls (Ü contains the ST byte 0x9c).
      let remaining = characterBytes - 1;
      while (
        remaining > 0 &&
        (bytes[index + 1] ?? 0) >= UTF8_CONTINUATION_MIN &&
        (bytes[index + 1] ?? 0) <= UTF8_CONTINUATION_MAX
      ) {
        index += 1;
        remaining -= 1;
      }
    } else {
      advanceParser(parser, byte, index);
    }
  }
  if (parser.state !== "plain") {
    return bytes.subarray(parser.start);
  }
  return incompleteUtf8Suffix(bytes);
}

function retainedOutput(events: readonly SeatEvent[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const event of events) {
    if (event.kind === "output") {
      chunks.push(event.bytes);
    }
  }
  const byteLength = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const output = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/** Cancels a prior parser state and clears the target display without disturbing the client's mouse modes. */
function completeRawPaint(paint: string, isAlternateScreen: boolean): string {
  if (isAlternateScreen) {
    return `${CANCEL_SEQUENCE}${ALTERNATE_SCREEN_ON}${CLEAR_SCREEN}${paint}`;
  }
  return `${CANCEL_SEQUENCE}${ALTERNATE_SCREEN_OFF}${paint}`;
}

export interface RawInitialPaintRequest {
  readonly stream: Pick<ActiveStream, "seat" | "label" | "flavor" | "decoder">;
  readonly retained: readonly SeatEvent[];
  readonly inputModes: string | undefined;
}

export interface RawPaintDelivery {
  readonly stream: ActiveStream;
  readonly paint: string;
}

/**
 * Replay reconstructs native scrollback and retained input modes, then a complete paint repairs
 * any cells missing from that bounded history. An unfinished parser suffix goes after the paint
 * so the next live bytes finish the same CSI, OSC, DCS or UTF-8 glyph.
 */
export function rawInitialPaint(
  ctx: { readonly features: Pick<ConnectionContext["features"], "screens"> },
  request: RawInitialPaintRequest,
): string | undefined {
  const { stream, retained, inputModes } = request;
  if (stream.flavor.kind !== "raw") {
    return undefined;
  }
  const drawing = ctx.features.screens.checkpoint(stream.seat);
  if (drawing === undefined) {
    return undefined;
  }
  const painted = ctx.features.screens.paint(stream.seat, drawing.size, { shouldRestoreInputModes: false });
  if (!painted.ok) {
    return undefined;
  }
  const isAlternateScreen = decoder.decode(drawing.screen).startsWith(ALTERNATE_SCREEN_ON);
  const bytes = retainedOutput(retained);
  const suffix = unfinishedTerminalSuffix(bytes);
  const replayDecoder = new TextDecoder();
  const replay = replayDecoder.decode(bytes.subarray(0, bytes.length - suffix.length), { stream: true });
  const continuation = replayDecoder.decode(suffix, { stream: true });
  // A complete paint ends in the default cell style. Restore the source's canonical pen after it
  // without saving or restoring a terminal cursor: SGR changes no cursor, including the saved one.
  const paint = `${inputModes ?? ""}${replay}${completeRawPaint(
    `${painted.value.bytes}${sgrFor(drawing.pen)}`,
    isAlternateScreen,
  )}${continuation}`;
  const framed = encodeOutputFrames(stream.label, paint);
  if (
    !framed.ok ||
    framed.value.length > MAX_OBSERVER_QUEUE_FRAMES ||
    framed.value.reduce((total, frame) => total + frame.byteLength, 0) > MAX_OBSERVER_QUEUE_BYTES
  ) {
    // Keep the ordinary bounded replay and its divergence recovery when a whole paint cannot fit.
    return undefined;
  }
  // Only the unfinished UTF-8 bytes need state in the live decoder; terminal escapes are in paint.
  stream.decoder.decode(suffix, { stream: true });
  return paint;
}

/** A complete raw redraw can exceed a wire frame, so it takes the same safe split as live output. */
export function sendRawPaint(ctx: ConnectionContext, delivery: RawPaintDelivery): void {
  const { stream, paint } = delivery;
  if (ctx.isEnded || ctx.hasReleased || stream.isGone) {
    return;
  }
  const framed = encodeOutputFrames(stream.label, paint);
  if (!framed.ok) {
    throw new Error("raw screen checkpoint could not be framed");
  }
  if (enqueueStreamFrames(ctx, { stream, frames: framed.value })) {
    flush(ctx);
  }
}
