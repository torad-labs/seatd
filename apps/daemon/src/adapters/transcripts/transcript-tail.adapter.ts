import { fstatSync } from "node:fs";
import { NEWLINE_BYTE, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";
import { extractAssistantText } from "./turn-extraction.policy.ts";

const KIBIBYTE = 1024;
const MEBIBYTE: number = KIBIBYTE * KIBIBYTE;
const FLEET_TAIL_KIBIBYTES = 256;
const WIDEST_TAIL_MEBIBYTES = 4;
/**
 * The tail read for the last assistant reply. Fleet reads 64 to 256 KB; a stretch of tool output can
 * push the reply past that, so the read widens twice before it gives up and status falls back to the screen.
 */
const TAIL_WINDOW_BYTES: readonly number[] = [
  FLEET_TAIL_KIBIBYTES * KIBIBYTE,
  MEBIBYTE,
  WIDEST_TAIL_MEBIBYTES * MEBIBYTE,
];

const utf8 = new TextDecoder();

/** The assistant's text on one line of a transcript; undefined for a blank line, one that is not JSON, or no assistant text. */
function assistantTextOfLine(line: string): string | undefined {
  const raw = line.trim();
  if (raw.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  const assistantText = extractAssistantText(parsed);
  if (assistantText !== undefined && assistantText.trim().length > 0) {
    return assistantText;
  }
  return undefined;
}

/** The newest assistant text among the lines of the file's last `window` bytes. */
function latestAssistantInTail(
  descriptor: number,
  options: { readonly size: number; readonly window: number },
): string | undefined {
  const start = Math.max(0, options.size - options.window);
  // From one byte early, the window's first line is whole when that byte is a newline; otherwise it is cut and dropped.
  const bytes = readRange(descriptor, { from: Math.max(0, start - 1), to: options.size });
  let begin = 0;
  if (start > 0) {
    const firstNewline = bytes.indexOf(NEWLINE_BYTE);
    if (firstNewline < 0) {
      return undefined;
    }
    begin = firstNewline + 1;
  }
  const lines = utf8.decode(bytes.subarray(begin)).split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const assistantText = assistantTextOfLine(lines[index] ?? "");
    if (assistantText !== undefined) {
      return assistantText;
    }
  }
  return undefined;
}

/** The newest assistant reply in the file's tail, read in widening windows. Undefined when none is in reach. */
export function readLatestAssistant(path: string): string | undefined {
  return withDescriptor(path, (descriptor: number): string | undefined => {
    const { size } = fstatSync(descriptor);
    for (const window of TAIL_WINDOW_BYTES) {
      const text = latestAssistantInTail(descriptor, { size, window });
      if (text !== undefined) {
        return text;
      }
      if (window >= size) {
        break;
      }
    }
    return undefined;
  });
}
