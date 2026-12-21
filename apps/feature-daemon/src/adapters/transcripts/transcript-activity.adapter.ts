import { fstatSync } from "node:fs";
import type { ActivityRecord, ActivityRecordRules } from "#kernel/activity-record.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { NEWLINE_BYTE, NotRegularFileError, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/** Raised when a transcript line is not a valid activity record so the tail walk aborts instead of returning a stale one. */
class MalformedActivityRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MalformedActivityRecordError";
  }
}

/** One bounded tail read per status, never the whole session on the daemon event loop. */
const MAX_TAIL_BYTES = 262_144;
const utf8 = new TextDecoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return isJsonRecord(value);
}

function recordOf(line: string, rules: ActivityRecordRules): ActivityRecord | undefined {
  const value: unknown = JSON.parse(line);
  if (!isRecord(value)) {
    throw new MalformedActivityRecordError("not a transcript object");
  }
  const record: Record<string, unknown> = value;
  const rule = rules.rules.find((candidate) =>
    Object.entries(candidate.match).every(
      ([key, wanted]) => Object.hasOwn(record, key) && record[key] === wanted,
    ),
  );
  if (rule === undefined) {
    return undefined;
  }
  const stamp = record[rules.timestamp];
  let at = Number.NaN;
  if (typeof stamp === "string") {
    at = Date.parse(stamp);
  } else if (typeof stamp === "number") {
    at = stamp;
  }
  if (!Number.isFinite(at)) {
    throw new MalformedActivityRecordError("activity record has no valid timestamp");
  }
  return { state: rule.state, at };
}

/** The lines that begin and end inside the last `window` bytes, oldest first, and whether the file's last is one. */
function tailLines(
  descriptor: number,
  window = MAX_TAIL_BYTES,
): { readonly lines: readonly string[]; readonly isLastWhole: boolean } {
  const { size } = fstatSync(descriptor);
  const start = Math.max(0, size - window);
  const bytes = readRange(descriptor, { from: Math.max(0, start - 1), to: size });
  const isLastWhole = bytes.at(-1) === NEWLINE_BYTE;
  let begin = 0;
  if (start > 0) {
    begin = bytes.indexOf(NEWLINE_BYTE) + 1;
  }
  const end = bytes.lastIndexOf(NEWLINE_BYTE) + 1;
  if ((start > 0 && begin === 0) || end <= begin) {
    return { lines: [], isLastWhole };
  }
  return { lines: utf8.decode(bytes.subarray(begin, end)).trimEnd().split("\n"), isLastWhole };
}

/** The tail's complete lines, none when its last line is still being written or no line ends inside it. */
export function completeTail(descriptor: number): readonly string[] {
  const { lines, isLastWhole } = tailLines(descriptor);
  if (!isLastWhole) {
    return [];
  }
  return lines;
}

/** The tail's written lines: a last line still being written is left for the next read. */
export function writtenTail(descriptor: number): readonly string[] {
  return tailLines(descriptor).lines;
}

/**
 * The written lines of a window larger than the tail, for the one read that must take in more than a tail holds (a cut
 * tail that cannot say whether a tool use is still open). Bounded by its caller, never the whole file.
 */
export function writtenWindow(descriptor: number, window: number): readonly string[] {
  return tailLines(descriptor, window).lines;
}

/** One validated process-owned JSON record using the same declarative matching as JSONL. */
export function readActivityRecord(text: string, rules: ActivityRecordRules): ActivityRecord | undefined {
  try {
    return recordOf(text, rules);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof MalformedActivityRecordError) {
      return undefined;
    }
    throw error;
  }
}

/** Newest complete lifecycle record in the seat's own transcript; uncertain tails give no evidence. */
export function readTranscriptActivity(path: string, rules: ActivityRecordRules): ActivityRecord | undefined {
  try {
    return withDescriptor(path, (descriptor) => {
      const lines = completeTail(descriptor);
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index];
        if (line !== undefined && line.trim().length > 0) {
          const activity = recordOf(line, rules);
          if (activity !== undefined) {
            return activity;
          }
        }
      }
    });
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      error instanceof MalformedActivityRecordError ||
      error instanceof NotRegularFileError ||
      isExpectedFsError(error)
    ) {
      return undefined;
    }
    throw error;
  }
}

/** Whether a file of this many bytes is longer than the tail a read keeps to. */
export function isCutByTail(size: number): boolean {
  return size > MAX_TAIL_BYTES;
}

export { MAX_TAIL_BYTES };
