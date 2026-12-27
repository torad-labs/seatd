const NEWLINE = "\n";

/**
 * The text without whitespace. A program wraps a long line where it likes, drops the space it wraps at and shows
 * a tab as spaces, so the box is searched for text by its words alone.
 */
export function squeezed(text: string): string {
  return text.replaceAll(/\s+/gu, "");
}

/** A paste fold rule as the pieces are cut by: the newline limit is already the one the screen's rows allow. */
export interface TurnPieceRule {
  readonly maxChars: number;
  readonly maxNewlines: number;
}

/**
 * Cuts a message into the pieces it is entered by, one bracketed paste each, so that no piece is folded by the
 * program into a marker such as `[Pasted text #1]` (docs/harness-profiles.md, Entry): each piece holds at most
 * `maxChars` UTF-16 code units, as Claude Code's `text.length` counts them, and at most `maxNewlines` newlines.
 * Greedy, each piece but the last as long as the rule allows, a surrogate pair never split, and the pieces joined
 * are the text exactly. Undefined when the text cannot be cut under the rule: it has a newline and the newline
 * limit is below 1, or a character is longer than `maxChars` alone. An empty text has no pieces.
 */
export function splitTurnText(text: string, rule: TurnPieceRule): readonly string[] | undefined {
  const pieces: string[] = [];
  let piece = "";
  let newlines = 0;
  for (const character of text) {
    const isNewline = character === NEWLINE;
    if (isNewline && rule.maxNewlines < 1) {
      return undefined;
    }
    if (character.length > rule.maxChars) {
      return undefined;
    }
    const isFull =
      piece.length + character.length > rule.maxChars || (isNewline && newlines >= rule.maxNewlines);
    if (isFull) {
      pieces.push(piece);
      piece = "";
      newlines = 0;
    }
    piece += character;
    if (isNewline) {
      newlines += 1;
    }
  }
  if (piece.length > 0) {
    pieces.push(piece);
  }
  return pieces;
}
