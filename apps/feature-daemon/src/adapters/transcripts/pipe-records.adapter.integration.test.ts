/**
 * The records a pipe seat's inbox reads from a real transcript file: only lines appended past an offset, only those
 * that hold a string asked for, never a line still being written, and a replaced file read from its start.
 */

import { expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecordLines, transcriptEnd } from "./pipe-records.adapter.ts";

const UUID = "0b7c2d1e-4f5a-4b6c-8d9e-0f1a2b3c4d5e";
const ENQUEUE = '{"type":"queue-operation","operation":"enqueue","content":"Ship it"}';
const TAKEN = `{"type":"user","uuid":"${UUID}","message":{"role":"user","content":"Ship it"}}`;
/** A tool result of about three chunks, so a read crosses chunk boundaries inside one line. */
const TOOL_RESULT_BYTES = 3_000_000;
const TOOL_RESULT = `{"type":"user","uuid":"other","message":{"content":"${"x".repeat(TOOL_RESULT_BYTES)}"}}`;
/** Where the session's write of the user record is cut, as a read can find it. */
const CUT_AT = 20;

function withTranscript(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "seatd-pipe-records-"));
  try {
    run(join(dir, "session.jsonl"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a read from the end of the transcript sees only the lines written after it that hold what is asked", () => {
  withTranscript((path) => {
    writeFileSync(path, `${TAKEN}\n`);
    const from = transcriptEnd(path);
    appendFileSync(path, `${ENQUEUE}\n${TOOL_RESULT}\n${TAKEN}\n`);

    const read = readRecordLines(path, { from, needles: [UUID] });

    expect(read?.lines).toEqual([TAKEN]);
    expect(read?.next).toBe(transcriptEnd(path));
  });
});

test("a line still being written is left for the next read, which reads it whole", () => {
  withTranscript((path) => {
    writeFileSync(path, `${ENQUEUE}\n${TAKEN.slice(0, CUT_AT)}`);
    const first = readRecordLines(path, { from: 0, needles: ["Ship it"] });
    appendFileSync(path, `${TAKEN.slice(CUT_AT)}\n`);

    const second = readRecordLines(path, { from: first?.next ?? 0, needles: ["Ship it"] });

    expect(first?.lines).toEqual([ENQUEUE]);
    expect(second?.lines).toEqual([TAKEN]);
  });
});

test("a file shorter than where the last read ended was replaced, and is read from its start", () => {
  withTranscript((path) => {
    writeFileSync(path, `${TOOL_RESULT}\n`);
    const from = transcriptEnd(path);
    writeFileSync(path, `${TAKEN}\n`);

    expect(readRecordLines(path, { from, needles: [UUID] })?.lines).toEqual([TAKEN]);
  });
});

test("no file at the path reads as none, and its end is 0", () => {
  withTranscript((path) => {
    expect(readRecordLines(path, { from: 0, needles: [UUID] })).toBeUndefined();
    expect(transcriptEnd(path)).toBe(0);
  });
});
