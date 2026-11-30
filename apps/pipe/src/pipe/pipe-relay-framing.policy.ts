/*
 * Pure byte-level framing for `seatd-pipe`'s input relay (pipe-relay.service.ts): concatenating chunks and scanning
 * the opening bytes of a line against a control prefix so non-control lines stream through without being held. The
 * same scan tells a line that opens with a marked prefix, such as a user message's, which streams on as any other.
 */

const NEWLINE = 0x0a;
const EMPTY = new Uint8Array(0);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface PrefixScanState {
  pending: Uint8Array;
  control: Uint8Array | undefined;
  isLineStart: boolean;
  isAtBoundary: boolean;
}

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

/** The user prefix the relay looks for, when it has someone to tell of a user line. */
function toldUserPrefixes(
  options: { readonly userPrefix?: string; onUserLine?(): void } | undefined,
): readonly string[] {
  if (options?.userPrefix === undefined || options.onUserLine === undefined) {
    return [];
  }
  return [options.userPrefix];
}

/** Formats an unknown thrown value into a concise message for stderr diagnostics. */
function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

export type { FirstLineState, PrefixScanState };
export {
  bytesOf,
  describeError,
  EMPTY,
  joined,
  keepFirstLine,
  lineTextOf,
  NEWLINE,
  scanPrefix,
  startsWithBytes,
  toldUserPrefixes,
};
