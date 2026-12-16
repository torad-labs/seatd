import type { ScreenCapture } from "./screen.types.ts";

const UTF8_CONTINUATION_MIN = 0x80;
const UTF8_CONTINUATION_MAX = 0xbf;

const MAX_CAPTURE_BYTES = 131_072;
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
