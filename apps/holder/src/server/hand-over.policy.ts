import {
  type EncodedFrame,
  encodeData,
  encodeHeldEnd,
  encodeReplayData,
  encodeReplayEnd,
  encodeReplayResize,
  encodeTerminal,
} from "@seatd/holder-protocol/holder-encoders";
import type { BytesFields, HolderExit } from "@seatd/holder-protocol/holder-messages.types";
import {
  MAX_FRAME_DATA_BYTES,
  MAX_GRID_EXTENT,
  MAX_TERMINAL_ID,
} from "@seatd/holder-protocol/holder-protocol";
import type { ReplayEntry, TerminalSnapshot } from "#features/terminals/terminal.types.ts";
import type { JsonValue } from "#kernel/json-value.ts";

/*
 * The frames a controller is handed when it takes the terminals over (doc 20 section 4): each held terminal, its
 * replay in order, and `heldEnd`. They are made one at a time, as the connection is ready for each, so a hand-over
 * never holds every replay encoded at once. Bytes longer than one frame carries go in as many frames as they need.
 */

/** The longest exit a `terminal` frame carries: a code and a signal never come together, so this is wider. */
const WIDEST_EXIT: HolderExit = { code: Number.MAX_SAFE_INTEGER, signal: "SIGWINCH" };

function* _bytesFrames(
  id: number,
  bytes: Uint8Array,
  encode: (fields: BytesFields) => EncodedFrame,
  maxPayloadBytes: number = MAX_FRAME_DATA_BYTES,
): Generator<EncodedFrame, undefined> {
  const step = Math.max(1, Math.min(MAX_FRAME_DATA_BYTES, maxPayloadBytes));
  for (let start = 0; start < bytes.byteLength; start += step) {
    yield encode({ id, bytes: bytes.subarray(start, start + step) });
  }
  return undefined;
}

function* _replayEntryFrames(id: number, entry: ReplayEntry): Generator<EncodedFrame, undefined> {
  if (entry.kind === "chunk") {
    yield* _bytesFrames(id, entry.bytes, encodeReplayData);
  } else {
    yield encodeReplayResize({ id, cols: entry.size.cols, rows: entry.size.rows });
  }
  return undefined;
}

function* _terminalFrames(terminal: TerminalSnapshot): Generator<EncodedFrame, undefined> {
  const { id, replay } = terminal;
  yield encodeTerminal({
    id,
    pid: terminal.pid,
    cols: terminal.size.cols,
    rows: terminal.size.rows,
    tag: terminal.tag,
    spawnedAt: terminal.spawnedAt,
    offset: terminal.offset,
    exit: terminal.exit,
    replay: { cols: replay.size.cols, rows: replay.size.rows, isTruncated: replay.isTruncated },
  });
  if (replay.screen !== undefined) {
    yield* _bytesFrames(id, replay.screen, encodeReplayData);
  }
  for (const entry of replay.entries) {
    yield* _replayEntryFrames(id, entry);
  }
  yield encodeReplayEnd({ id });
  return undefined;
}

/** Every held terminal with its replay, then `heldEnd`, made as they are pulled. */
export function* handOverFrames(terminals: readonly TerminalSnapshot[]): Generator<EncodedFrame, undefined> {
  for (const terminal of terminals) {
    yield* _terminalFrames(terminal);
  }
  yield encodeHeldEnd();
  return undefined;
}

/** Whether a tag fits the `terminal` frame that hands it back, whatever the terminal's numbers grow to. */
export function fitsHandOver(tag: JsonValue): boolean {
  const widest = encodeTerminal({
    id: MAX_TERMINAL_ID,
    pid: Number.MAX_SAFE_INTEGER,
    cols: MAX_GRID_EXTENT,
    rows: MAX_GRID_EXTENT,
    tag,
    spawnedAt: Number.MAX_SAFE_INTEGER,
    offset: Number.MAX_SAFE_INTEGER,
    exit: WIDEST_EXIT,
    replay: { cols: MAX_GRID_EXTENT, rows: MAX_GRID_EXTENT, isTruncated: false },
  });
  return widest.ok;
}

/** One chunk a terminal read, as the `data` frames that carry it live. */
export function dataFrames(
  id: number,
  chunk: Uint8Array,
  options: { readonly maxPayloadBytes?: number } = {},
): EncodedFrame[] {
  return [..._bytesFrames(id, chunk, encodeData, options.maxPayloadBytes)];
}
