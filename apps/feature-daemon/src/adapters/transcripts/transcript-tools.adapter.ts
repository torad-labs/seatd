import { fstatSync } from "node:fs";
import type { ToolRecordRules } from "#features/harnesses/harness.types.ts";
import type { TranscriptModelOutput } from "#kernel/model-output.ts";
import { hasToolRecord, runningToolUses } from "#kernel/record-rules.ts";
import { completeTail, isCutByTail } from "./transcript-activity.adapter.ts";
import { NotRegularFileError, withDescriptor } from "./transcript-bytes.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/*
 * What a seat's transcript says of its model's output: when the file last grew, and whether the turn waits on the
 * model or on a tool at work, read from the same bounded tail the activity read keeps to. A tool use the tail starts
 * and does not end is open. A tail cut from a longer file with no tool record in it cannot say whether a tool started
 * before it is still open, and a last record still being written cannot be read: both are unknown, never guessed.
 */

function parsedLines(lines: readonly string[]): unknown[] {
  const records: unknown[] = [];
  for (const line of lines) {
    try {
      records.push(JSON.parse(line));
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }
  return records;
}

function outputOf(descriptor: number, rules: ToolRecordRules): TranscriptModelOutput {
  const { size, mtimeMs } = fstatSync(descriptor);
  const grewAt = Math.floor(mtimeMs);
  const lines = completeTail(descriptor);
  if (lines.length === 0 && size > 0) {
    return { grewAt, waitingOn: "unknown", openTools: undefined };
  }
  const records = parsedLines(lines);
  const toolRules = { toolStarted: rules.started, toolEnded: rules.ended };
  if (isCutByTail(size) && !hasToolRecord(records, toolRules)) {
    return { grewAt, waitingOn: "unknown", openTools: undefined };
  }
  const openTools = runningToolUses(records, toolRules).length;
  if (openTools > 0) {
    return { grewAt, waitingOn: "tool", openTools };
  }
  return { grewAt, waitingOn: "model", openTools };
}

/** The transcript's model output, or undefined when the file cannot be read. */
export function readTranscriptModelOutput(
  path: string,
  rules: ToolRecordRules,
): TranscriptModelOutput | undefined {
  try {
    return withDescriptor(path, (descriptor) => outputOf(descriptor, rules));
  } catch (error) {
    if (error instanceof NotRegularFileError || isExpectedFsError(error)) {
      return undefined;
    }
    throw error;
  }
}
