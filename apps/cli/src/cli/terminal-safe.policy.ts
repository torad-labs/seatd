import type { Output } from "./cli-environment.types.ts";

/**
 * What `seatd` may hand a terminal. A command prints text a seat wrote, an assistant's last words, a
 * message's text, an episode label, and a terminal acts on the control characters in it: OSC 52 writes the
 * operator's clipboard, other sequences retitle the window or answer back as typed input. So no control
 * character reaches the terminal as one. Each is printed as its own escape, `\u001b` for Escape, where it
 * can be read and does nothing.
 *
 * A tab and a line feed stay, since text is made of them. A carriage return would let a line overwrite the
 * one before it, so it is escaped, except as half of a Windows line ending, which is read as a line feed.
 * The C1 controls are escaped too, because a terminal in UTF-8 mode may honor them (`U+009D` opens an OSC
 * string, as Escape followed by `]` does). The escape is valid inside a JSON string, so a `--json` line parses to the
 * same value after it: JSON itself escapes the C0 controls but leaves DEL and C1 as they are.
 */

const DIRECTION_OR_BREAK = /[\p{Bidi_Control}\p{Zl}\p{Zp}]/gu;
const TAB = 0x09;
const LINE_FEED = 0x0a;
const LAST_C0 = 0x1f;
const DELETE = 0x7f;
const LAST_C1 = 0x9f;
const HEX_RADIX = 16;
/** An escape's digits: `\u` and four of them, as JSON writes one. */
const ESCAPE_DIGITS = 4;

function isTerminalControl(code: number): boolean {
  if (code <= LAST_C0) {
    return code !== TAB && code !== LINE_FEED;
  }
  return code >= DELETE && code <= LAST_C1;
}

function escapeOf(code: number): string {
  return `\\u${code.toString(HEX_RADIX).padStart(ESCAPE_DIGITS, "0")}`;
}

/** The text with every control character printed as its escape. Text without one is returned as it is. */
export function escapeControls(text: string): string {
  const unixText = text.replaceAll("\r\n", "\n");
  let escaped = "";
  for (let index = 0; index < unixText.length; index += 1) {
    const code = unixText.charCodeAt(index);
    if (isTerminalControl(code)) {
      escaped += escapeOf(code);
    } else {
      escaped += unixText[index] ?? "";
    }
  }
  return escaped.replace(DIRECTION_OR_BREAK, (character) => escapeOf(character.charCodeAt(0)));
}

/**
 * What a bin prints as its last resort, when its command threw and nothing caught it: what Bun's own
 * report would show, escaped like every other line. That is the message and stack, the fields a socket or
 * file error carries its useful part in, such as `code`, `errno`, `syscall` and `path`, and the cause with
 * its own stack. The message can hold a seat name, a path or a daemon's reason, and Bun's report would
 * print it as it is.
 */
export function uncaughtErrorText(error: unknown): string {
  return escapeControls(Bun.inspect(error).trimEnd());
}

/** A sink whose every line, to standard output or standard error, has its control characters escaped. */
export function terminalSafeOutput(output: Output): Output {
  const safe: Output = {
    out: (line: string): void => output.out(escapeControls(line)),
    err: (line: string): void => output.err(escapeControls(line)),
  };
  if (output.writeOut === undefined) {
    return safe;
  }
  // A sink that can wait for a line keeps that, with the same escapes.
  const writeOut = output.writeOut.bind(output);
  return { ...safe, writeOut: (line: string) => writeOut(escapeControls(line)) };
}
