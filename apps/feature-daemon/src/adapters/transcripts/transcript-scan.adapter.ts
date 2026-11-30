import { hasNativePeerReceipt } from "./peer-receipt.policy.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { type ByteRange, joinBytes, NEWLINE_BYTE, readRange } from "./transcript-bytes.adapter.ts";
import { extractUserText, turnIdOf } from "./turn-extraction.policy.ts";

const KIBIBYTE = 1024;
const MEBIBYTE: number = KIBIBYTE * KIBIBYTE;
/** Counting reads a file this many bytes at a time, so no read holds more than one chunk and a line. */
const SCAN_CHUNK_BYTES: number = MEBIBYTE;
const MAX_CARRIED_LINE_MIB = 16;
/** Maximum carried bytes for an unterminated transcript line before skipping until the next newline. */
const MAX_CARRIED_LINE_BYTES: number = MAX_CARRIED_LINE_MIB * MEBIBYTE;
/** Characters JSON writes as themselves, never as an escape. */
const LITERAL_RUN = /[A-Za-z0-9_.:-]{4,}/gu;
/** Runs beyond the few longest add little to the cost of ruling a line out. */
const MAX_LITERAL_RUNS = 6;

const utf8 = new TextDecoder();

/** A scan under way: the lines settled so far, and the bytes of a line the last chunk cut. */
interface ScanState {
  settledCount: number;
  settledTo: number;
  carried: Uint8Array[];
  carriedBytes: number;
  isDroppingOverlong: boolean;
}

/** A line that is a user turn holding the message, and the id that tells it from a copy of it, if it has one. */
type TurnMatch = { readonly kind: "match"; readonly turnId: string | undefined } | { readonly kind: "none" };

const NO_MATCH: TurnMatch = { kind: "none" };

function matchUserTurn(line: string, query: TurnQuery): TurnMatch {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return NO_MATCH;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return NO_MATCH;
    }
    throw error;
  }
  if (query.nativeMessageId !== undefined) {
    if (hasNativePeerReceipt(parsed, query.nativeMessageId)) {
      return { kind: "match", turnId: `peer:${query.nativeMessageId}` };
    }
    return NO_MATCH;
  }
  const userText = extractUserText(parsed);
  if (userText === undefined || !normalizeTranscriptText(userText).includes(query.normalized)) {
    return NO_MATCH;
  }
  return { kind: "match", turnId: turnIdOf(parsed) };
}

/** The match for one line, parsed only when it holds every literal the query has beyond its anchor. */
function matchLine(line: string, query: TurnQuery, others: readonly string[]): TurnMatch {
  if (others.every((literal) => line.includes(literal))) {
    return matchUserTurn(line, query);
  }
  return NO_MATCH;
}

/** Whether a match is a turn not counted yet. The id of one that is joins `counted`. */
function isNewTurn(match: TurnMatch, counted: Set<string>): boolean {
  if (match.kind !== "match") {
    return false;
  }
  if (match.turnId === undefined) {
    return true;
  }
  if (counted.has(match.turnId)) {
    return false;
  }
  counted.add(match.turnId);
  return true;
}

/**
 * Where the next line worth reading starts: the line that holds the next hit of the anchor, or the line
 * at `lineStart` when the query has no anchor. Undefined when the anchor occurs no more.
 */
function nextLineStart(text: string, lineStart: number, anchor: string | undefined): number | undefined {
  if (anchor === undefined) {
    return lineStart;
  }
  const hit = text.indexOf(anchor, lineStart);
  if (hit < 0) {
    return undefined;
  }
  return text.lastIndexOf("\n", hit) + 1;
}

/** Where the line that starts at `from` ends: at its newline, or at the text's end when it has none. */
function lineEndFrom(text: string, from: number): number {
  const newline = text.indexOf("\n", from);
  if (newline < 0) {
    return text.length;
  }
  return newline;
}

/** The lines worth reading: every line, or only the ones that hold the query's anchor. */
function candidateLines(text: string, anchor: string | undefined): string[] {
  const lines: string[] = [];
  let lineStart = 0;
  while (lineStart <= text.length) {
    const from = nextLineStart(text, lineStart, anchor);
    if (from === undefined) {
      break;
    }
    const lineEnd = lineEndFrom(text, from);
    lines.push(text.slice(from, lineEnd));
    lineStart = lineEnd + 1;
  }
  return lines;
}

/**
 * The distinct user turns among `text`'s lines that hold the message. Each line counts at most once, and a
 * line that repeats a turn already in `counted` not at all; each turn counted is added to `counted`.
 */
function countMatchingLines(text: string, scope: CountOptions): number {
  const { query, counted } = scope;
  const [anchor, ...others] = query.literals;
  return candidateLines(text, anchor).filter((line) => isNewTurn(matchLine(line, query, others), counted))
    .length;
}

function resetCarried(state: ScanState, tail: Uint8Array | undefined): void {
  if (tail !== undefined && tail.byteLength > 0) {
    state.carried = [tail];
    state.carriedBytes = tail.byteLength;
  } else {
    state.carried = [];
    state.carriedBytes = 0;
  }
  state.isDroppingOverlong = false;
}

/** Takes one chunk into the scan: its whole lines are counted, and a line it cuts is carried into the next chunk. */
function absorbChunk(
  state: ScanState,
  chunk: { readonly bytes: Uint8Array; readonly start: number },
  scope: CountOptions,
): void {
  if (state.isDroppingOverlong) {
    const firstNewline = chunk.bytes.indexOf(NEWLINE_BYTE);
    if (firstNewline < 0) {
      return;
    }
    state.settledTo = chunk.start + firstNewline + 1;
    resetCarried(state, undefined);
    if (firstNewline + 1 < chunk.bytes.length) {
      absorbChunk(
        state,
        { bytes: chunk.bytes.subarray(firstNewline + 1), start: chunk.start + firstNewline + 1 },
        scope,
      );
    }
    return;
  }
  const lastNewline = chunk.bytes.lastIndexOf(NEWLINE_BYTE);
  if (lastNewline < 0) {
    if (state.carriedBytes + chunk.bytes.byteLength > MAX_CARRIED_LINE_BYTES) {
      state.carried = [];
      state.carriedBytes = 0;
      state.isDroppingOverlong = true;
      return;
    }
    state.carried.push(chunk.bytes);
    state.carriedBytes += chunk.bytes.byteLength;
    return;
  }
  const lines = joinBytes([...state.carried, chunk.bytes.subarray(0, lastNewline + 1)]);
  state.settledCount += countMatchingLines(utf8.decode(lines), scope);
  state.settledTo = chunk.start + lastNewline + 1;
  resetCarried(state, chunk.bytes.subarray(lastNewline + 1));
}

/** The matches on a final line that has no newline yet. They do not join `counted`: the line is read again once it ends. */
function countUnterminated(carried: readonly Uint8Array[], scope: CountOptions): number {
  if (carried.length === 0) {
    return 0;
  }
  return countMatchingLines(utf8.decode(joinBytes(carried)), {
    query: scope.query,
    counted: new Set(scope.counted),
  });
}

/**
 * What a user turn must hold for a message to match it. `literals` are runs of the message that JSON
 * writes as themselves, longest first, so a raw line that lacks any of them cannot hold the message
 * and is skipped without parsing. A message with no such run parses every line.
 */
export interface TurnQuery {
  readonly normalized: string;
  readonly literals: readonly string[];
  readonly nativeMessageId?: string | undefined;
}

/** The query a scan answers, and the ids of the matching turns it has already counted. */
export interface CountOptions {
  readonly query: TurnQuery;
  readonly counted: Set<string>;
}

/** What one scan of a byte range found. */
export interface RangeCount {
  /** Matching turns on lines that end in a newline. */
  readonly settledCount: number;
  /** The offset just past the last of those lines. */
  readonly settledTo: number;
  /** A match on a final line that has no newline yet, which the harness may still be writing. */
  readonly unterminatedCount: number;
}

export function turnQuery(normalized: string, nativeMessageId?: string): TurnQuery {
  if (nativeMessageId !== undefined) {
    return { normalized: nativeMessageId, literals: [nativeMessageId], nativeMessageId };
  }
  const runs = new Set<string>(normalized.match(LITERAL_RUN) ?? []);
  const literals = [...runs].sort((left, right) => right.length - left.length).slice(0, MAX_LITERAL_RUNS);
  return { normalized, literals };
}

/**
 * Counts the distinct matching user turns in a byte range, one chunk at a time. A range that starts inside
 * a line begins with a fragment that is not JSON and is skipped; a line a chunk boundary cuts is carried
 * into the next chunk whole. The turns on whole lines join `counted`; one on a final line not yet whole
 * does not, since it is read again once the harness ends it.
 */
export function scanRange(descriptor: number, range: ByteRange, scope: CountOptions): RangeCount {
  const state: ScanState = {
    settledCount: 0,
    settledTo: range.from,
    carried: [],
    carriedBytes: 0,
    isDroppingOverlong: false,
  };
  let position = range.from;
  while (position < range.to) {
    const chunkStart = position;
    const bytes = readRange(descriptor, {
      from: chunkStart,
      to: Math.min(chunkStart + SCAN_CHUNK_BYTES, range.to),
    });
    if (bytes.length === 0) {
      break;
    }
    position += bytes.length;
    absorbChunk(state, { bytes, start: chunkStart }, scope);
  }
  return {
    settledCount: state.settledCount,
    settledTo: state.settledTo,
    unterminatedCount: countUnterminated(state.carried, scope),
  };
}
