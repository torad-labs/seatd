import { fstatSync } from "node:fs";
import type { TerminalTurnReading } from "@seatd/protocol/terminal-turn";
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

type Read = Omit<TerminalTurnReading, "reason" | "isUnsent">;

/** Its line is still being written. A delivery is confirmed as soon as the line can be read, before it ends. */
const UNFINISHED: Read = {
  state: "waiting",
  at: null,
  isOpener: false,
  reply: null,
  isInterrupted: false,
  others: [],
};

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

/** The turn with its records named so that no record of another transcript has the same name. */
function marked(path: string, turn: TerminalTurn): Read {
  const nameOf = (at: number): string => `${Bun.hash(path)}:${at}`;
  return {
    ...turn,
    at: nameOf(turn.at),
    others: turn.others.map(({ at, text }) => ({ at: nameOf(at), text })),
  };
}

function isStillThere(descriptor: number, { offset, mark }: Followed): boolean {
  return sameBytes(readRange(descriptor, { from: offset - mark.length, to: offset }), mark);
}

/** Reads on from where a turn's transcript was left. A line still being written waits for its end: it is the `tail`. */
function readOn(
  descriptor: number,
  followed: Followed,
  size: number,
): { readonly followed: Followed; readonly tail: string } {
  const { offset, reading } = followed;
  const bytes = readRange(descriptor, { from: offset, to: size });
  const whole = bytes.subarray(0, bytes.lastIndexOf(NEWLINE_BYTE) + 1);
  const tail = new TextDecoder().decode(bytes.subarray(whole.length));
  if (whole.length === 0) {
    return { followed, tail };
  }
  for (const line of new TextDecoder().decode(whole).split("\n")) {
    reading.add(line);
  }
  const end = offset + whole.length;
  const mark = readRange(descriptor, { from: Math.max(0, end - MARK_BYTES), to: end });
  return { followed: { ...followed, offset: end, mark }, tail };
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

  read(path: string, { input, ordinal, rules }: Query): Read | undefined {
    const text = normalizeTranscriptText(input);
    const key = JSON.stringify([path, ordinal, text]);
    return withDescriptor(path, (descriptor: number): Read | undefined => {
      const { dev, ino, size } = fstatSync(descriptor);
      if (size > MAX_TRANSCRIPT_BYTES) {
        throw new Error("the transcript is past what is read for one turn");
      }
      const afresh = (): Followed => ({
        file: `${dev}:${ino}`,
        reading: new TurnReading({ text, ordinal }, rules),
        rules,
        offset: 0,
        mark: new Uint8Array(0),
      });
      const known = this.#known(key, descriptor, rules);
      let { followed, tail } = readOn(descriptor, known ?? afresh(), size);
      if (known !== undefined && followed.reading.turn?.state === "ended") {
        // What is said of it now is said for good, so it is taken from the file as it is and not as it was once read.
        ({ followed, tail } = readOn(descriptor, afresh(), size));
      }
      const { turn } = followed.reading;
      this.#followed.delete(key);
      const isUnfinished = turn === undefined && followed.reading.isDueOn(tail);
      if (turn?.state === "running" || isUnfinished) {
        this.#keep(key, followed);
      }
      if (isUnfinished) {
        return UNFINISHED;
      }
      return turn && marked(path, turn);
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
