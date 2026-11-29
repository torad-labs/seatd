import { fstatSync } from "node:fs";
import type { ActivityRecord, ActivityRecordRules } from "#kernel/activity-record.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import { NEWLINE_BYTE, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";

/** One bounded tail read per status, never the whole session on the daemon event loop. */
const MAX_TAIL_BYTES = 262_144;
const utf8 = new TextDecoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return isJsonRecord(value);
}

function recordOf(line: string, rules: ActivityRecordRules): ActivityRecord | undefined {
  const value: unknown = JSON.parse(line);
  if (!isRecord(value)) {
    throw new Error("not a transcript object");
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
    throw new Error("activity record has no valid timestamp");
  }
  return { state: rule.state, at };
}

function completeTail(descriptor: number): readonly string[] {
  const { size } = fstatSync(descriptor);
  const start = Math.max(0, size - MAX_TAIL_BYTES);
  const bytes = readRange(descriptor, { from: Math.max(0, start - 1), to: size });
  if (bytes.length === 0 || bytes.at(-1) !== NEWLINE_BYTE) {
    return [];
  }
  let begin = 0;
  if (start > 0) {
    begin = bytes.indexOf(NEWLINE_BYTE) + 1;
    if (begin === 0) {
      return [];
    }
  }
  return utf8.decode(bytes.subarray(begin)).trimEnd().split("\n");
}

/** One validated process-owned JSON record using the same declarative matching as JSONL. */
export function readActivityRecord(text: string, rules: ActivityRecordRules): ActivityRecord | undefined {
  try {
    return recordOf(text, rules);
  } catch {
    return undefined;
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
  } catch {
    return undefined;
  }
}
