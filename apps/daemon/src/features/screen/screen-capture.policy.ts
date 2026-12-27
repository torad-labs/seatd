import type { ScreenCapture } from "./screen.types.ts";

const UTF8_CONTINUATION_MIN = 0x80;
const UTF8_CONTINUATION_MAX = 0xbf;

const MAX_CAPTURE_BYTES = 131_072;

/** Where the row before the one ending at `rowEnd` ends, or -1 when there is none. */
function previousRowEnd(text: string, rowEnd: number): number {
  if (rowEnd < 1) {
    return -1;
  }
  return text.lastIndexOf("\n", rowEnd - 1);
}

export const MAX_CAPTURE_LINES = 10_000;
export const DEFAULT_CAPTURE_LINES = 1000;

/** Keep the newest UTF-8 text within the same response bound the native engine enforces. */
export function boundedCapture(rows: readonly string[], lines: number): ScreenCapture {
  const selected = rows.slice(-lines);
  const bytes = new TextEncoder().encode(`${selected.join("\n")}\n`);
  let start = Math.max(0, bytes.length - MAX_CAPTURE_BYTES);
  const isTruncated = selected.length < rows.length || start > 0;
  let byte = bytes[start];
  while (byte !== undefined && byte >= UTF8_CONTINUATION_MIN && byte <= UTF8_CONTINUATION_MAX) {
    start += 1;
    byte = bytes[start];
  }
  return { text: new TextDecoder().decode(bytes.subarray(start)), isTruncated };
}

/**
 * The scrollback a checkpoint carries: the newest `MAX_CAPTURE_LINES` of `rows`, oldest first, stopping once the
 * rows alone reach the byte bound, the last of them whole. A capture of the rebuilt screen, with its visible rows
 * after them, then truncates exactly when the original's does.
 */
export function boundedHistory(rows: readonly string[]): readonly string[] {
  const kept: string[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (let index = rows.length - 1; index >= 0 && kept.length < MAX_CAPTURE_LINES; index -= 1) {
    const row = rows[index] ?? "";
    kept.push(row);
    bytes += encoder.encode(row).length + 1;
    if (bytes >= MAX_CAPTURE_BYTES) {
      break;
    }
  }
  return kept.reverse();
}

/**
 * The newest `lines` rows of a capture whose rows each end in a newline, as the engine's own capture of that many
 * lines reads: truncated when it leaves rows out. A capture of `MAX_CAPTURE_LINES` rows, kept when a seat's process
 * ends, answers any smaller request from it.
 */
export function newestRows(capture: ScreenCapture, lines: number): ScreenCapture {
  let rowEnd = capture.text.length - 1;
  for (let kept = 0; kept < lines; kept += 1) {
    rowEnd = previousRowEnd(capture.text, rowEnd);
  }
  if (rowEnd < 0) {
    return capture;
  }
  return { text: capture.text.slice(rowEnd + 1), isTruncated: true };
}
