/*
 * The keys `seatd top` reads from the terminal in raw mode, from the text a read brought: printable characters, the
 * arrows, Enter, Backspace, Escape and Ctrl-C. Another escape sequence, a function key or a mouse report, is skipped
 * whole, so none of its bytes reads as a key.
 */

const ESC = "\u001b";
/** The first and last bytes a CSI sequence ends with. */
const CSI_FINAL = { first: 0x40, last: 0x7e } as const;
/** An SS3 sequence is its two bytes and one more. */
const SS3_LENGTH = 3;
const FIRST_PRINTABLE = " ";

type TopKey =
  | { readonly kind: "char"; readonly char: string }
  | { readonly kind: "up" | "down" | "enter" | "escape" | "backspace" | "interrupt" };

/** The sequences that are keys of their own, longest first where one begins another. */
const SEQUENCES: readonly (readonly [string, Exclude<TopKey["kind"], "char">])[] = [
  [`${ESC}[A`, "up"],
  [`${ESC}OA`, "up"],
  [`${ESC}[B`, "down"],
  [`${ESC}OB`, "down"],
  ["\r\n", "enter"],
  ["\r", "enter"],
  ["\n", "enter"],
  ["\u007f", "backspace"],
  ["\b", "backspace"],
  ["\u0003", "interrupt"],
];

/** Where the escape sequence at `at` ends, or `at + 1` for an Escape on its own. */
function escapeEnd(text: string, at: number): number {
  const kind = text[at + 1];
  if (kind === "O" && at + SS3_LENGTH <= text.length) {
    return at + SS3_LENGTH;
  }
  if (kind !== "[") {
    return at + 1;
  }
  for (let end = at + 2; end < text.length; end += 1) {
    const code = text.charCodeAt(end);
    if (code >= CSI_FINAL.first && code <= CSI_FINAL.last) {
      return end + 1;
    }
  }
  return text.length;
}

/** The key sequence that starts at `at`, if one does. */
function sequenceAt(text: string, at: number): (typeof SEQUENCES)[number] | undefined {
  for (const sequence of SEQUENCES) {
    if (text.startsWith(sequence[0], at)) {
      return sequence;
    }
  }
  return undefined;
}

/** The keys the text holds, in order. */
function keysOf(text: string): TopKey[] {
  const keys: TopKey[] = [];
  let at = 0;
  while (at < text.length) {
    const sequence = sequenceAt(text, at);
    if (sequence !== undefined) {
      keys.push({ kind: sequence[1] });
      at += sequence[0].length;
    } else if (text[at] === ESC) {
      const end = escapeEnd(text, at);
      if (end === at + 1) {
        keys.push({ kind: "escape" });
      }
      at = end;
    } else {
      const char = String.fromCodePoint(text.codePointAt(at) ?? 0);
      if (char >= FIRST_PRINTABLE) {
        keys.push({ kind: "char", char });
      }
      at += char.length;
    }
  }
  return keys;
}

export type { TopKey };
export { keysOf };
