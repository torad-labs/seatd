// How the export hands gitleaks a text so that it reads every credential in it whole: in pieces, each one fragment to
// gitleaks, each running into the next by more than any credential is long, and none read as a binary file.
//
// gitleaks 8.30.1 reads a file 100,000 bytes at a time, looks up to 25,000 further for a blank line to cut at, and
// reads what follows in fragments that share no byte with it (sources/file.go, sources/common.go). A credential a cut
// goes through is in no fragment whole, and gitleaks reports it nowhere. It also reads a file's first bytes for the
// marks of a binary file and skips the file if it finds one (h2non/filetype 1.1.3, whose marks lie as deep as an ISO
// image's at byte 32,769, read only in a file longer than 32,773), so a piece begins with blank bytes past the
// deepest of them it can hold.

/** The most bytes a file may hold for gitleaks to read it as one fragment: one read, with nothing after it. */
const PIECE = 100_000;
/** The blank bytes a piece begins with, spaces and then a line feed, past every mark of a binary file. */
const HEADER = 32_774;
/**
 * The blank bytes a piece shorter than HEADER begins with, too short to hold an ISO image's mark: past the deepest
 * mark left, tar's at bytes 257 to 261. Every other mark lies before it, or is read only after one at byte 0 or 4.
 */
const SHORT_HEADER = 262;
/** How many bytes of the text one piece holds. */
const SPAN: number = PIECE - HEADER;
/**
 * How far each piece runs into the next: half of what it holds, 33,613 bytes, longer than any credential gitleaks'
 * rules match but a private key block past that size, as a PGP key holding photographs can be.
 */
const OVERLAP: number = Math.floor(SPAN / 2);
const SPACE = 0x20;
const LINE_FEED = 0x0a;
/** The line of a piece its text starts on: line 1 is the header. */
const FIRST_LINE = 2;

/** One piece of a text as gitleaks is given it, and how many lines of the text come before it. */
interface Piece {
  readonly bytes: Uint8Array;
  readonly before: number;
}

/** `part` of a text after `header` blank bytes, the last of them a line feed. */
function pieceOf(part: Uint8Array, { header, before }: { header: number; before: number }): Piece {
  const bytes = new Uint8Array(header + part.length).fill(SPACE, 0, header - 1);
  bytes[header - 1] = LINE_FEED;
  bytes.set(part, header);
  return { bytes, before };
}

/** `text` in pieces gitleaks reads whole, so whatever of it is no longer than OVERLAP lies whole in one. */
function piecesOf(text: Uint8Array): Piece[] {
  if (SHORT_HEADER + text.length < HEADER) {
    return [pieceOf(text, { header: SHORT_HEADER, before: 0 })];
  }
  const pieces: Piece[] = [];
  let before = 0;
  let counted = 0;
  for (let start = 0; ; start += SPAN - OVERLAP) {
    for (; counted < start; counted += 1) {
      before += Number(text[counted] === LINE_FEED);
    }
    pieces.push(pieceOf(text.subarray(start, start + SPAN), { header: HEADER, before }));
    if (start + SPAN >= text.length) {
      return pieces;
    }
  }
}

/** The line of the text, counted from 1, that `line` of `piece` is, or undefined for a line of its header. */
function lineInText(piece: Piece, line: number): number | undefined {
  if (line < FIRST_LINE) {
    return undefined;
  }
  return piece.before + line - FIRST_LINE + 1;
}

export { lineInText, OVERLAP, PIECE, type Piece, piecesOf };
