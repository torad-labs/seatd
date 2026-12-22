import { fstatSync } from "node:fs";
import type { TerminalTurnRules } from "#features/harnesses/harness.types.ts";
import type { TerminalTurn } from "./terminal-turn.policy.ts";
import { TurnReading } from "./terminal-turn-reading.policy.ts";
import { normalizeTranscriptText } from "./transcript.policy.ts";
import { NEWLINE_BYTE, readRange, sameBytes, withDescriptor } from "./transcript-bytes.adapter.ts";

/** Past this a session is not read whole, and so not read at all: a part of a turn could be taken for the rest. */
const MAX_TRANSCRIPT_MIB = 256;
const KIBIBYTE = 1024;
const MAX_TRANSCRIPT_BYTES: number = MAX_TRANSCRIPT_MIB * KIBIBYTE * KIBIBYTE;
/** What is looked at again of the part already read, to know the file is still the same one. */
const MARK_BYTES = 256;
/** Turns followed at once. One whose bridge is gone is never asked about again, and makes room. */
const MAX_FOLLOWED = 64;

interface Query {
  readonly input: string;
  readonly ordinal: number;
  readonly rules: TerminalTurnRules;
}

/** A transcript read as far as its last whole line. */
interface Followed {
  readonly file: string;
  readonly reading: TurnReading;
  readonly rules: TerminalTurnRules;
  readonly offset: number;
  readonly mark: Uint8Array;
}

function isStillThere(descriptor: number, { offset, mark }: Followed): boolean {
  return sameBytes(readRange(descriptor, { from: offset - mark.length, to: offset }), mark);
}

/** Reads on from where a turn's transcript was left. A line still being written waits for its end. */
function readOn(descriptor: number, followed: Followed, size: number): Followed {
  const { offset, reading } = followed;
  const bytes = readRange(descriptor, { from: offset, to: size });
  const whole = bytes.subarray(0, bytes.lastIndexOf(NEWLINE_BYTE) + 1);
  if (whole.length === 0) {
    return followed;
  }
  for (const line of new TextDecoder().decode(whole).split("\n")) {
    reading.add(line);
  }
  const end = offset + whole.length;
  const mark = readRange(descriptor, { from: Math.max(0, end - MARK_BYTES), to: end });
  return { ...followed, offset: end, mark };
}

/**
 * The turn an input is in, by the occurrence its delivery was confirmed on. A turn that runs is asked about over and
 * over, so what was read of its transcript is kept and only what was added since is read.
 */
class TerminalTurns {
  readonly #followed = new Map<string, Followed>();

  #known(key: string, descriptor: number, rules: TerminalTurnRules): Followed | undefined {
    const followed = this.#followed.get(key);
    const { dev, ino, size } = fstatSync(descriptor);
    if (
      followed?.file === `${dev}:${ino}` &&
      followed.rules === rules &&
      size >= followed.offset &&
      isStillThere(descriptor, followed)
    ) {
      return followed;
    }
    return undefined;
  }

  read(path: string, { input, ordinal, rules }: Query): TerminalTurn | undefined {
    const text = normalizeTranscriptText(input);
    const key = JSON.stringify([path, ordinal, text]);
    return withDescriptor(path, (descriptor: number): TerminalTurn | undefined => {
      const { dev, ino, size } = fstatSync(descriptor);
      if (size > MAX_TRANSCRIPT_BYTES) {
        throw new Error("the transcript is past what is read for one turn");
      }
      const from = this.#known(key, descriptor, rules) ?? {
        file: `${dev}:${ino}`,
        reading: new TurnReading({ text, ordinal }, rules),
        rules,
        offset: 0,
        mark: new Uint8Array(0),
      };
      const followed = readOn(descriptor, from, size);
      const { turn } = followed.reading;
      this.#followed.delete(key);
      if (turn?.state === "running") {
        this.#keep(key, followed);
      }
      return turn;
    });
  }

  #keep(key: string, followed: Followed): void {
    this.#followed.set(key, followed);
    const [oldest] = this.#followed.keys();
    if (this.#followed.size > MAX_FOLLOWED && oldest !== undefined) {
      this.#followed.delete(oldest);
    }
  }
}

export { TerminalTurns };
