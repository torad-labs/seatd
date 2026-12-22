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

/** The turn an input is in, by the occurrence its delivery was confirmed on. A line still being written is left. */
function readTerminalTurn(
  path: string,
  query: { readonly input: string; readonly ordinal: number; readonly rules: TerminalTurnRules },
): TerminalTurn | undefined {
  return withDescriptor(path, (descriptor: number): TerminalTurn | undefined => {
    const { size } = fstatSync(descriptor);
    if (size > MAX_TRANSCRIPT_BYTES) {
      throw new Error("the transcript is past what is read for one turn");
    }
    const bytes = readRange(descriptor, { from: 0, to: size });
    return terminalTurnIn(
      linesIn(bytes.subarray(0, bytes.lastIndexOf(NEWLINE_BYTE) + 1)),
      { text: normalizeTranscriptText(query.input), ordinal: query.ordinal },
      query.rules,
    );
  });
}

export { readTerminalTurn };
