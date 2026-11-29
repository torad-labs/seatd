/**
 * The text without whitespace. A program wraps a long line where it likes and drops the space it wraps at, and
 * joins messages it moves back by newlines, so the box is searched for a message by its words alone.
 */
function squeezed(text: string): string {
  return text.replaceAll(/\s+/gu, "");
}

export { squeezed };
