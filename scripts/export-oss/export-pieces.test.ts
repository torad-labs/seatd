import { expect, test } from "bun:test";
import fc from "fast-check";
import { lineInText, OVERLAP, PIECE, piecesOf } from "./export-pieces.ts";

/**
 * That the pieces the export hands gitleaks hold every short run of a text whole, each no longer than gitleaks reads
 * as one fragment and each blank at its start past every mark of a binary file it can hold, and that a line of a
 * piece names the line of the text it is.
 */

const LINE_FEED = 0x0a;
const SPACE = 0x20;
const FILLER = 0x78;
const OPEN = 0x3c;
const CLOSE = 0x3e;
const MARK = 0x79;
/** One byte in this many of the filler is a line feed. */
const LINE_EVERY = 41;
const LONGEST_TEXT = 400_000;
/** The shortest run the property hides: its two ends. */
const SHORTEST_RUN = 2;
/**
 * The last bytes of the deepest marks gitleaks' file-type check reads to skip a file (filetype 1.1.3): an ISO image's,
 * read only in a file longer than it, and tar's, the deepest of the rest.
 */
const ISO_MARK_END = 32_773;
const TAR_MARK_END = 261;

/** `length` bytes of filler, with a line feed where `seed` puts one, so lines fall anywhere. */
function fillerOf(length: number, seed: number): Uint8Array {
  return Uint8Array.from({ length }, (_, at) => {
    if ((at * seed + seed) % LINE_EVERY === 0) {
      return LINE_FEED;
    }
    return FILLER;
  });
}

/** A run of `length` bytes the filler never holds, so finding it finds this one place. */
function runOf(length: number): Uint8Array {
  return Uint8Array.from({ length }, (_, at) => {
    if (at === 0) {
      return OPEN;
    }
    if (at === length - 1) {
      return CLOSE;
    }
    return MARK;
  });
}

const ascii = new TextDecoder();

/** Where `run` starts in `bytes`, or -1: every byte here is ASCII, so a character is a byte. */
function indexOf(bytes: Uint8Array, run: Uint8Array): number {
  return ascii.decode(bytes).indexOf(ascii.decode(run));
}

/** How many bytes a piece's blank header takes: up to and with its first line feed. */
function headerOf(bytes: Uint8Array): number {
  return bytes.indexOf(LINE_FEED) + 1;
}

/** The text a piece holds after its header. */
function textOf(bytes: Uint8Array): Uint8Array {
  return bytes.subarray(headerOf(bytes));
}

function linesIn(bytes: Uint8Array): number {
  return bytes.filter((byte) => byte === LINE_FEED).length;
}

test("each piece fits one gitleaks fragment and its blank header never maps to the source", () => {
  const edge = ISO_MARK_END - TAR_MARK_END - 1;
  fc.assert(
    fc.property(fc.integer({ min: 0, max: LONGEST_TEXT }), fc.integer({ min: 1 }), (length, seed) => {
      const text = fillerOf(length, seed);
      const pieces = piecesOf(text);
      expect(pieces.length).toBeGreaterThanOrEqual(Math.max(1, Math.ceil(length / PIECE)));
      for (const piece of pieces) {
        const { bytes } = piece;
        expect(lineInText(piece, 1)).toBeUndefined();
        const header = headerOf(bytes);
        expect(bytes.length).toBeLessThanOrEqual(PIECE);
        expect(bytes.subarray(0, header - 1).every((byte) => byte === SPACE)).toBe(true);
        expect(header).toBeGreaterThan(TAR_MARK_END);
        // A piece long enough to hold an ISO image's mark is blank past it.
        expect(bytes.length <= ISO_MARK_END || header > ISO_MARK_END).toBe(true);
      }
      const first = textOf(pieces[0]?.bytes ?? new Uint8Array(0));
      const last = textOf(pieces.at(-1)?.bytes ?? new Uint8Array(0));
      expect(text.subarray(0, first.length)).toEqual(first);
      expect(text.subarray(text.length - last.length)).toEqual(last);
    }),
    // Always exercise both sides of the short header limit and both single and multi-piece inputs.
    {
      examples: [
        [edge - 1, 1],
        [edge, 1],
        [edge + 1, 1],
        [edge + 2, 1],
        [1, 1],
        [PIECE, 1],
      ],
      numRuns: 106,
    },
  );
});

test("any run no longer than the overlap lies whole in a piece, on the line of the text it is on", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: LONGEST_TEXT }),
      fc.integer({ min: SHORTEST_RUN, max: OVERLAP }),
      fc.double({ min: 0, max: 1, noNaN: true }),
      fc.integer({ min: 1 }),
      (around, runLength, place, seed) => {
        const at = Math.floor(place * around);
        const run = runOf(runLength);
        const filler = fillerOf(around, seed);
        const text = new Uint8Array(around + runLength);
        text.set(filler.subarray(0, at));
        text.set(run, at);
        text.set(filler.subarray(at), at + runLength);
        const holding = piecesOf(text).filter(({ bytes }) => indexOf(textOf(bytes), run) !== -1);
        expect(holding.length).toBeGreaterThan(0);
        const lineOfRun = linesIn(text.subarray(0, at)) + 1;
        for (const piece of holding) {
          const inPiece =
            linesIn(piece.bytes.subarray(0, headerOf(piece.bytes) + indexOf(textOf(piece.bytes), run))) + 1;
          expect(lineInText(piece, inPiece)).toBe(lineOfRun);
        }
      },
    ),
  );
});
