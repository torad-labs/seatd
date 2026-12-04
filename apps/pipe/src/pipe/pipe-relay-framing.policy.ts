/*
 * Pure byte-level framing for `seatd-pipe`'s input relay (pipe-relay.service.ts): concatenating chunks and scanning
 * the opening bytes of a line against a control prefix so non-control lines stream through without being held. The
 * same scan tells a line that opens with a marked prefix, such as a user message's, which streams on as any other.
 */

const NEWLINE = 0x0a;
const OPEN_BRACE = 0x7b;
const MAX_SNIFF_BYTES = 65_536;
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PrefixScanState {
  pending: Uint8Array;
  control: Uint8Array | undefined;
  sniff: Uint8Array | undefined;
  isLineStart: boolean;
  isAtBoundary: boolean;
}

type BufferedStep =
  | { readonly kind: "hold"; readonly next: number }
  | { readonly kind: "control"; readonly line: Uint8Array; readonly next: number }
  | { readonly kind: "sniffed"; readonly line: Uint8Array; readonly next: number }
  | { readonly kind: "flush"; readonly bytes: Uint8Array; readonly next: number };

function joined(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) {
    return parts[0] ?? EMPTY;
  }
  const length = parts.reduce((total, part) => total + part.length, 0);
  const all = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** Each prefix as the bytes a line opens with. */
function bytesOf(prefixes: readonly string[]): Uint8Array[] {
  return prefixes.map((prefix) => encoder.encode(prefix));
}

/** A whole line's text, without its newline. */
function lineTextOf(line: Uint8Array): string {
  return decoder.decode(line.subarray(0, line.length - 1));
}

function startsWithBytes(bytes: Uint8Array, prefix: Uint8Array): boolean {
  return bytes.length >= prefix.length && prefix.every((byte, index) => bytes[index] === byte);
}

function matchesPrefix(pending: Uint8Array, prefix: Uint8Array): boolean {
  if (pending.length > prefix.length) {
    return false;
  }
  for (let index = 0; index < pending.length; index += 1) {
    if (pending[index] !== prefix[index]) {
      return false;
    }
  }
  return true;
}

function isExactly(pending: Uint8Array, prefixes: readonly Uint8Array[]): boolean {
  return prefixes.some((prefix) => prefix.length === pending.length && matchesPrefix(pending, prefix));
}

/**
 * Scans bytes at line start against `prefixes`, held whole, and `marks`, which stream on; returns any plain bytes to
 * flush, the next offset, and whether the line opened with a mark.
 */
function scanPrefix(
  state: PrefixScanState,
  prefixes: readonly Uint8Array[],
  chunk: Uint8Array,
  scan: { readonly from: number; readonly marks: readonly Uint8Array[] },
): { readonly flush: Uint8Array | undefined; readonly next: number; readonly isMarked?: boolean } {
  const watched = [...prefixes, ...scan.marks];
  for (let at = scan.from; at < chunk.length; at += 1) {
    const byte = chunk[at] ?? 0;
    const next = at + 1;
    state.pending = joined([state.pending, chunk.subarray(at, next)]);
    if (isExactly(state.pending, scan.marks)) {
      const flush = state.pending;
      state.pending = EMPTY;
      state.isLineStart = false;
      return { flush, next, isMarked: true };
    }
    if (isExactly(state.pending, prefixes)) {
      state.control = state.pending;
      state.pending = EMPTY;
      state.isLineStart = false;
      state.isAtBoundary = false;
      return { flush: undefined, next };
    }
    const stillPossible =
      byte !== NEWLINE &&
      watched.some((prefix) => prefix.length > state.pending.length && matchesPrefix(state.pending, prefix));
    if (!stillPossible) {
      const flush = state.pending;
      state.pending = EMPTY;
      state.isLineStart = byte === NEWLINE;
      return { flush, next };
    }
    state.isAtBoundary = false;
  }
  return { flush: undefined, next: chunk.length };
}

/** What the relay keeps of the caller's first line, to put it in again before a replacement's input. */
interface FirstLineState {
  readonly firstLine: Uint8Array[] | undefined;
  isFirstLineDone: boolean;
}

/** Keeps the bytes of the caller's first line, up to its newline, as they pass. */
function keepFirstLine(state: FirstLineState, bytes: Uint8Array): void {
  if (state.firstLine === undefined || state.isFirstLineDone) {
    return;
  }
  const end = bytes.indexOf(NEWLINE);
  if (end === -1) {
    state.firstLine.push(bytes.slice());
    return;
  }
  state.firstLine.push(bytes.slice(0, end + 1));
  state.isFirstLineDone = true;
}

/**
 * The user prefix the relay streams on, telling of each user line as it passes: when it has someone to tell, and the
 * options do not decide user lines, which are then read whole (`stepBufferedLine` sniffs them) and told when sent.
 */
function toldUserPrefixes(
  options:
    | { readonly userPrefix?: string; onUserLine?(): void; decideUserLine?(line: string): unknown }
    | undefined,
): readonly string[] {
  if (
    options?.userPrefix === undefined ||
    options.onUserLine === undefined ||
    options.decideUserLine !== undefined
  ) {
    return [];
  }
  return [options.userPrefix];
}

/**
 * How long a sniffed line is held before it goes on undecided: whole, when the options decide user messages, since a
 * user message is decided whole however long it is (a pasted image); else as long as a control line can be.
 */
function sniffLimitOf(options: { decideUserLine?(line: string): unknown } | undefined): number {
  if (options?.decideUserLine !== undefined) {
    return Number.POSITIVE_INFINITY;
  }
  return MAX_SNIFF_BYTES;
}

/** Advances any buffered control or sniffed JSON line in `chunk` starting at `at`, held up to `sniffLimit` bytes. */
function stepBufferedLine(
  state: PrefixScanState,
  chunk: Uint8Array,
  scan: { readonly at: number; readonly sniffLimit: number },
): BufferedStep | undefined {
  const { at } = scan;
  if (state.control !== undefined) {
    const end = chunk.indexOf(NEWLINE, at);
    if (end === -1) {
      state.control = joined([state.control, chunk.subarray(at)]);
      return { kind: "hold", next: chunk.length };
    }
    const line = joined([state.control, chunk.subarray(at, end + 1)]);
    state.control = undefined;
    state.isLineStart = true;
    return { kind: "control", line, next: end + 1 };
  }
  if (state.sniff === undefined) {
    return undefined;
  }
  const end = chunk.indexOf(NEWLINE, at);
  if (end === -1) {
    const piece = chunk.subarray(at);
    if (state.sniff.length + piece.length > scan.sniffLimit) {
      const bytes = joined([state.sniff, piece]);
      state.sniff = undefined;
      return { kind: "flush", bytes, next: chunk.length };
    }
    state.sniff = joined([state.sniff, piece]);
    return { kind: "hold", next: chunk.length };
  }
  const line = joined([state.sniff, chunk.subarray(at, end + 1)]);
  state.sniff = undefined;
  state.isLineStart = true;
  return { kind: "sniffed", line, next: end + 1 };
}

/** Returns the next plain-line segment in `chunk` from `at`, updating `state.isLineStart` at newlines. */
function nextPlainSegment(
  state: PrefixScanState,
  chunk: Uint8Array,
  at: number,
): {
  readonly bytes: Uint8Array;
  readonly next: number;
} {
  const end = chunk.indexOf(NEWLINE, at);
  let stop = chunk.length;
  if (end !== -1) {
    stop = end + 1;
    state.isLineStart = true;
  }
  return { bytes: chunk.subarray(at, stop), next: stop };
}

/** Whether a non-marked prefix flush opens a JSON object that should be sniffed for arbitrary key order. */
function startsJsonObjectMidLine(bytes: Uint8Array, isMarked: boolean | undefined): boolean {
  return isMarked !== true && bytes[0] === OPEN_BRACE && bytes.at(-1) !== NEWLINE;
}

/** Formats an unknown thrown value into a concise message for stderr diagnostics. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export type { BufferedStep, FirstLineState, PrefixScanState };
export {
  bytesOf,
  describeError,
  EMPTY,
  joined,
  keepFirstLine,
  lineTextOf,
  NEWLINE,
  nextPlainSegment,
  scanPrefix,
  sniffLimitOf,
  startsJsonObjectMidLine,
  startsWithBytes,
  stepBufferedLine,
  toldUserPrefixes,
};
