import { fstatSync } from "node:fs";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import { holdsNewestToolUses, movesSince, runningToolUses, valueAt } from "#kernel/record-rules.ts";
import type { TranscriptModelAsk } from "./seat-reader.types.ts";
import { isCutByTail, writtenTail } from "./transcript-activity.adapter.ts";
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
 * A tool use the tail starts and does not end is open. A cut tail may have lost the start of one still at work: of
 * tool uses started together, some before the cut, it shows only the ends of those that ended. So with none open in
 * it, the turn waits on the model only when the tail holds its newest tool uses whole, a record before the first and
 * no end of one it did not see start; otherwise who the turn waits on is unknown, never guessed.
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

function outputOf(descriptor: number, ask: TranscriptModelAsk): TranscriptModelOutput | undefined {
  const isCut = isCutByTail(fstatSync(descriptor).size);
  const dated = datedRecords(writtenTail(descriptor), ask.timestamp);
  const since = sinceOf(dated, { ask, isCut });
  if (since === undefined) {
    return undefined;
  }
  const records = dated.map(({ record }) => record);
  const toolRules = { toolStarted: ask.model.tools.started, toolEnded: ask.model.tools.ended };
  const openTools = runningToolUses(records, toolRules).length;
  if (openTools > 0) {
    return { since, waitingOn: "tool", openTools };
  }
  if (isCut && !holdsNewestToolUses(records, toolRules)) {
    return { since, waitingOn: "unknown", openTools: undefined };
  }
  return { since, waitingOn: "model", openTools };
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
