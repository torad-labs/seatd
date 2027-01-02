const FIRST_PRINTABLE = 32;
const DELETE_KEY = 127;
const LINE_END = /\r\n?/gu;
const COMMAND = /^\/\S+/u;

/** A message as AGY reads any paste: one kind of line end, a tab as four spaces, and nothing blank around it. */
function pasteOf(text: string): string {
  return text.replaceAll(LINE_END, "\n").replaceAll("\t", "    ").trim();
}

/** Whether the text can be pasted whole: it holds no key that would end the paste or press anything. */
function safePaste(text: string): boolean {
  if (!text) {
    return false;
  }
  for (const character of text) {
    const code = character.charCodeAt(0);
    if ((code < FIRST_PRINTABLE && character !== "\n") || code === DELETE_KEY) {
      return false;
    }
  }
  return true;
}

/** The command a message begins with, as `/help`. */
function commandOf(text: string): string | undefined {
  return COMMAND.exec(text)?.[0];
}

/**
 * What is typed for a message. A command alone is followed by a space, which AGY drops: without it AGY's menu is open,
 * and Enter takes the command the menu finds nearest and not the one that was sent.
 */
function typedOf(text: string): string {
  if (commandOf(text) === text) {
    return `${text} `;
  }
  return text;
}

export { commandOf, pasteOf, safePaste, typedOf };
