import { byteSize, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";

/*
 * The records a pipe seat's inbox reads (docs/harness-profiles.md section 14): the lines a program appended to its transcript
 * since a byte offset, and only those that hold one of the strings asked for, so a turn's long tool results are
 * never parsed. A read takes the file in 1 MiB chunks and ends at the last complete line, so a line still being
 * written is read whole the next time.
 */

const CHUNK_BYTES = 1_048_576;
const MAX_LINE_CHARS = 16_777_216;
const NEWLINE = 0x0a;

/** The lines read, and the byte after the last complete one, where the next read starts. */
interface RecordLines {
  readonly lines: readonly string[];
  readonly next: number;
}

/** The byte after the last newline in [from, to), or `from` when the span holds none. */
function lastLineEnd(descriptor: number, span: { readonly from: number; readonly to: number }): number {
  let end = span.to;
  while (end > span.from) {
    const start = Math.max(span.from, end - CHUNK_BYTES);
    const bytes = readRange(descriptor, { from: start, to: end });
    const index = bytes.lastIndexOf(NEWLINE);
    if (index >= 0) {
      return start + index + 1;
    }
    end = start;
  }
  return span.from;
}

interface ChunkLineState {
  carried: string;
  isDroppingOverlong: boolean;
  readonly kept: string[];
}

function appendMatchingLines(lines: readonly string[], needles: readonly string[], kept: string[]): void {
  for (const line of lines) {
    if (needles.some((needle) => line.includes(needle))) {
      kept.push(line);
    }
  }
}

function consumeDecodedChunk(state: ChunkLineState, chunkText: string, needles: readonly string[]): void {
  if (state.isDroppingOverlong) {
    const recoveryNewline = chunkText.indexOf("\n");
    if (recoveryNewline === -1) {
      return;
    }
    state.isDroppingOverlong = false;
    const lines = chunkText.slice(recoveryNewline + 1).split("\n");
    state.carried = lines.pop() ?? "";
    appendMatchingLines(lines, needles, state.kept);
    return;
  }
  const lines = (state.carried + chunkText).split("\n");
  state.carried = lines.pop() ?? "";
  if (state.carried.length > MAX_LINE_CHARS) {
    state.carried = "";
    state.isDroppingOverlong = true;
  }
  appendMatchingLines(lines, needles, state.kept);
}

/** Splits [from, to), which ends at a newline, into its lines, keeping those that hold a needle. */
function linesIn(
  descriptor: number,
  options: { readonly from: number; readonly to: number; readonly needles: readonly string[] },
): string[] {
  const decoder = new TextDecoder();
  const state: ChunkLineState = { carried: "", isDroppingOverlong: false, kept: [] };
  for (let at = options.from; at < options.to; at += CHUNK_BYTES) {
    const chunkText = decoder.decode(
      readRange(descriptor, { from: at, to: Math.min(options.to, at + CHUNK_BYTES) }),
      { stream: true },
    );
    consumeDecodedChunk(state, chunkText, options.needles);
  }
  return state.kept;
}

/** The byte size of the transcript now, where a read that should see only later records starts; 0 when absent. */
function transcriptEnd(path: string): number {
  return byteSize(path) ?? 0;
}

/**
 * The complete lines from byte `from` that hold one of `needles`, and where the next read starts. A file shorter
 * than `from` was replaced, so it is read from its start. Undefined when no file is at the path; one that cannot be
 * read throws, so an unreadable transcript is never taken for one that shows nothing.
 */
function readRecordLines(
  path: string,
  options: { readonly from: number; readonly needles: readonly string[] },
): RecordLines | undefined {
  const size = byteSize(path);
  if (size === undefined) {
    return undefined;
  }
  let { from } = options;
  if (from > size) {
    from = 0;
  }
  return withDescriptor(path, (descriptor: number): RecordLines => {
    const next = lastLineEnd(descriptor, { from, to: size });
    if (options.needles.length === 0) {
      return { lines: [], next };
    }
    return { lines: linesIn(descriptor, { from, to: next, needles: options.needles }), next };
  });
}

export type { RecordLines };
export { readRecordLines, transcriptEnd };
