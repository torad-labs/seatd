import { fstatSync } from "node:fs";
import { readRange, sameBytes, withDescriptor } from "./transcript-bytes.adapter.ts";
import { type TurnQuery, turnQuery } from "./transcript-match.policy.ts";
import { scanRange } from "./transcript-scan.adapter.ts";

/** The bytes before a remembered offset that prove the file still continues from where it was read. */
const PROBE_BYTES = 64;
/** Messages in flight at once are few; this bounds the remembered counts if they never settle. */
const SCAN_PROGRESS_CAP = 256;
const MIN_MATCH_LENGTH = 4;

/** A count from the start of one file up to a line boundary, and the proof the file still continues from it. */
interface ScanProgress {
  readonly fileId: string;
  readonly settledTo: number;
  readonly settledCount: number;
  /** The ids of the matching turns counted up to `settledTo`, so a copy of one further on is not counted again. */
  readonly countedTurns: ReadonlySet<string>;
  readonly probe: Uint8Array;
}

/** Keeps the newest counts: a key set again moves to the end, and the oldest goes once the cap is passed. */
function remember(progress: Map<string, ScanProgress>, key: string, entry: ScanProgress): void {
  progress.delete(key);
  progress.set(key, entry);
  if (progress.size > SCAN_PROGRESS_CAP) {
    const oldest = progress.keys().next().value;
    if (oldest !== undefined) {
      progress.delete(oldest);
    }
  }
}

function isExtensionOf(
  descriptor: number,
  options: { readonly known: ScanProgress; readonly fileId: string; readonly size: number },
): boolean {
  const { known } = options;
  if (known.fileId !== options.fileId || options.size < known.settledTo) {
    return false;
  }
  const probe = readRange(descriptor, {
    from: Math.max(0, known.settledTo - PROBE_BYTES),
    to: known.settledTo,
  });
  return sameBytes(probe, known.probe);
}

/** The memory a call asking for `to` bytes may build on: none for a call asking for less than is already settled. */
function baseFor(known: ScanProgress | undefined, to: number): ScanProgress | undefined {
  if (known !== undefined && known.settledTo <= to) {
    return known;
  }
  return undefined;
}

function countFromStart(
  progress: Map<string, ScanProgress>,
  descriptor: number,
  options: { readonly key: string; readonly to: number; readonly query: TurnQuery },
): number {
  const { key, query } = options;
  const stat = fstatSync(descriptor);
  const fileId = `${stat.dev}:${stat.ino}`;
  let known = progress.get(key);
  if (known !== undefined && !isExtensionOf(descriptor, { known, fileId, size: stat.size })) {
    progress.delete(key);
    known = undefined;
  }
  // A call asking for less than is already settled is counted afresh and leaves the memory alone.
  const base = baseFor(known, options.to);
  const counted = new Set(base?.countedTurns ?? []);
  const scanned = scanRange(descriptor, { from: base?.settledTo ?? 0, to: options.to }, { query, counted });
  const settledCount = (base?.settledCount ?? 0) + scanned.settledCount;
  if (scanned.settledTo > (known?.settledTo ?? 0)) {
    remember(progress, key, {
      fileId,
      settledTo: scanned.settledTo,
      settledCount,
      countedTurns: counted,
      probe: readRange(descriptor, {
        from: Math.max(0, scanned.settledTo - PROBE_BYTES),
        to: scanned.settledTo,
      }),
    });
  }
  return settledCount + scanned.unterminatedCount;
}

/** What a count asks of a transcript: the bytes to look in, and the normalized message to look for. */
export interface TurnCountRequest {
  readonly from: number;
  readonly to: number;
  readonly normalized: string;
  readonly nativeMessageId?: string | undefined;
}

export interface TurnCounter {
  countUserTurns(path: string, request: TurnCountRequest): number;
}

/**
 * Counts matching user turns for the confirmation poll. A count from the start of a file is the
 * one the pump repeats every second for up to 180 s, so it is remembered up to the last complete
 * line and the next call reads only the bytes after it. Transcripts only grow; a file that shrank,
 * was replaced, or no longer holds the remembered bytes is counted afresh.
 */
export function createTurnCounter(): TurnCounter {
  const progress = new Map<string, ScanProgress>();
  return {
    countUserTurns: (path: string, request: TurnCountRequest): number => {
      if (
        (request.nativeMessageId === undefined && request.normalized.length < MIN_MATCH_LENGTH) ||
        request.to <= request.from
      ) {
        return 0;
      }
      const query = turnQuery(request.normalized, request.nativeMessageId);
      return withDescriptor(path, (descriptor: number): number => {
        if (request.from > 0) {
          const scanned = scanRange(
            descriptor,
            { from: request.from, to: request.to },
            { query, counted: new Set<string>() },
          );
          return scanned.settledCount + scanned.unterminatedCount;
        }
        return countFromStart(progress, descriptor, {
          key: `${path}\0${request.nativeMessageId ?? ""}\0${request.normalized}`,
          to: request.to,
          query,
        });
      });
    },
  };
}
