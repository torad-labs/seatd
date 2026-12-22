import { fstatSync } from "node:fs";
import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import { type TerminalTurn, terminalTurnIn } from "./terminal-turn.policy.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { NEWLINE_BYTE, readRange, withDescriptor } from "./transcript-bytes.adapter.ts";

/** Past this a session is not read whole, and so not read at all: a part of a turn could be taken for the rest. */
const MAX_TRANSCRIPT_MIB = 256;
const KIBIBYTE = 1024;
const MAX_TRANSCRIPT_BYTES: number = MAX_TRANSCRIPT_MIB * KIBIBYTE * KIBIBYTE;

function linesIn(bytes: Uint8Array): readonly string[] {
  return new TextDecoder().decode(bytes).split("\n");
}

/** The turn an input is in. `from` is the transcript's size when it was sent. A line still being written is left. */
function readTerminalTurn(
  path: string,
  query: { readonly input: string; readonly from: number; readonly rules: TerminalTurnRules },
): TerminalTurn {
  return withDescriptor(path, (descriptor: number): TerminalTurn => {
    const { size } = fstatSync(descriptor);
    if (size > MAX_TRANSCRIPT_BYTES) {
      throw new Error("the transcript is past what is read for one turn");
    }
    const bytes = readRange(descriptor, { from: 0, to: size });
    const whole = bytes.subarray(0, bytes.lastIndexOf(NEWLINE_BYTE) + 1);
    // A transcript written afresh is shorter than it was, and then every line of it is new.
    let start = 0;
    if (query.from > 0 && query.from <= whole.length) {
      start = whole.lastIndexOf(NEWLINE_BYTE, query.from - 1) + 1;
    }
    return terminalTurnIn(
      { before: linesIn(whole.subarray(0, start)), since: linesIn(whole.subarray(start)) },
      normalizeTranscriptText(query.input),
      query.rules,
    );
  });
}

export { readTerminalTurn };
