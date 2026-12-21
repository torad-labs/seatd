import { fstatSync } from "node:fs";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import {
  holdsNewestMessage,
  movesSince,
  runningToolUses,
  type ToolUseRules,
  valueAt,
} from "#kernel/record-rules.ts";
import type { TranscriptModelAsk } from "./seat-reader.types.ts";
import { isCutByTail, MAX_TAIL_BYTES, writtenTail, writtenWindow } from "./transcript-activity.adapter.ts";
import { NotRegularFileError, withDescriptor } from "./transcript-bytes.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/*
 * What a seat's transcript says of its model's output, read from the same bounded tail the activity read keeps to:
 * when the model's silence began, and whether the turn waits on the model or on a tool at work.
 *
 * The silence begins at the newest record the profile's `since` rules say moves it, by the record's own time, never
 * the file's: a program that keeps appending its own records, as Claude Code does while it retries a failed request to
 * its model, grows the file without the model saying anything. Records are compared by time, not by place, since a
 * program may write a record after one that is newer. When a tail cut from a longer file holds no record that moves the
 * silence, it began before the tail: the tail's oldest record bounds it, so a seat retrying for longer than the tail
 * holds still reads as silent, for at least that long. A last record still being written is left for the next read.
 *
 * A tool use the tail starts and does not end is open. A cut tail may have lost the start of one still at work: the
 * program writes a tool's end between two starts of one message, so of tool uses started together it may show only the
 * ends of those that ended. So with none open in it, the turn waits on the model only once the records read hold the
 * program's newest message whole, or the whole file. Where the tail does not, the read goes back from it in bounded
 * steps until one of those holds; past that bound who the turn waits on is unknown, never guessed, and so it is for a
 * program whose records do not say which message wrote them, since only the whole file ends that search.
 */

interface DatedRecord {
  readonly record: unknown;
  readonly at: number;
}

function parsedLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return undefined;
  }
}

function datedRecords(lines: readonly string[], timestamp: string): DatedRecord[] {
  const records: DatedRecord[] = [];
  for (const line of lines) {
    const record = parsedLine(line);
    const stamp = valueAt(record, timestamp);
    let at = Number.NaN;
    if (typeof stamp === "string") {
      at = Date.parse(stamp);
    } else if (typeof stamp === "number") {
      at = stamp;
    }
    if (Number.isFinite(at)) {
      records.push({ record, at });
    }
  }
  return records;
}

/** The newest time of a record that moves the silence; for a cut tail with none, the oldest record's time. */
function sinceOf(
  records: readonly DatedRecord[],
  options: { readonly ask: TranscriptModelAsk; readonly isCut: boolean },
): number | undefined {
  let newest: number | undefined;
  let oldest: number | undefined;
  for (const { record, at } of records) {
    if (movesSince(record, options.ask.model.since) && (newest === undefined || at > newest)) {
      newest = at;
    }
    if (oldest === undefined || at < oldest) {
      oldest = at;
    }
  }
  if (newest === undefined && options.isCut) {
    return oldest;
  }
  return newest;
}

/** How far back the read goes to take in the newest message, when the tail does not hold it whole. */
const MAX_REACH_BYTES = 4_194_304;
/** Each step back doubles the window, so the reach is spent in a handful of reads. */
const REACH_STEP = 2;

interface ToolReading {
  readonly waitingOn: "model" | "tool" | "unknown";
  readonly openTools: number | undefined;
}

function toolReadingOf(records: readonly unknown[], rules: ToolUseRules, isCut: boolean): ToolReading {
  const openTools = runningToolUses(records, rules).length;
  if (openTools > 0) {
    return { waitingOn: "tool", openTools };
  }
  if (isCut && !holdsNewestMessage(records, rules)) {
    return { waitingOn: "unknown", openTools: undefined };
  }
  return { waitingOn: "model", openTools };
}

/**
 * Who the turn waits on. A cut window that does not hold the newest message whole is read again from further back, in
 * doubling steps, until it does or the reach is spent.
 */
function waitingOf(
  descriptor: number,
  options: { readonly size: number; readonly rules: ToolUseRules; readonly timestamp: string },
): ToolReading {
  const { size, rules, timestamp } = options;
  let bytes = MAX_TAIL_BYTES;
  let reading = toolReadingOf(datedRecordsOf(writtenTail(descriptor), timestamp), rules, isCutByTail(size));
  while (reading.waitingOn === "unknown" && bytes < MAX_REACH_BYTES && bytes < size) {
    bytes *= REACH_STEP;
    const window = writtenWindow(descriptor, bytes);
    reading = toolReadingOf(datedRecordsOf(window, timestamp), rules, size > bytes);
  }
  return reading;
}

function datedRecordsOf(lines: readonly string[], timestamp: string): unknown[] {
  return datedRecords(lines, timestamp).map(({ record }) => record);
}

function outputOf(descriptor: number, ask: TranscriptModelAsk): TranscriptModelOutput | undefined {
  const { size } = fstatSync(descriptor);
  const isCut = isCutByTail(size);
  const dated = datedRecords(writtenTail(descriptor), ask.timestamp);
  const since = sinceOf(dated, { ask, isCut });
  if (since === undefined) {
    return undefined;
  }
  const rules = {
    toolStarted: ask.model.tools.started,
    toolEnded: ask.model.tools.ended,
    inMessage: ask.model.tools.inMessage,
  };
  const { waitingOn, openTools } = waitingOf(descriptor, { size, rules, timestamp: ask.timestamp });
  return { since, waitingOn, openTools };
}

/** The transcript's model output, or undefined when the file cannot be read or holds no dated record to say it. */
export function readTranscriptModelOutput(
  path: string,
  ask: TranscriptModelAsk,
): TranscriptModelOutput | undefined {
  try {
    return withDescriptor(path, (descriptor) => outputOf(descriptor, ask));
  } catch (error) {
    if (error instanceof NotRegularFileError || isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}
