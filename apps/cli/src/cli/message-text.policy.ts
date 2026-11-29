import type { CommandTokens } from "./command-tokens.policy.ts";

/** Where a command's text comes from: the words on the line, or standard input. */
export type MessageText =
  | { readonly kind: "words"; readonly text: string }
  /** `isExplicit` is true for a lone `-`; false when no words were given at all. */
  | { readonly kind: "stdin"; readonly isExplicit: boolean };

/** The text of a command whose operands end in free-form text: the words after the seat, or standard input. */
export function messageTextOf(tokens: CommandTokens): MessageText {
  const words = [...tokens.operands.slice(1), ...(tokens.tail ?? [])];
  if (words.length === 0) {
    return { kind: "stdin", isExplicit: false };
  }
  if (words.length === 1 && words[0] === "-") {
    return { kind: "stdin", isExplicit: true };
  }
  return { kind: "words", text: words.join(" ") };
}
