/*
 * The terminal a seat's PTY is, and the `TERM` and `COLORTERM` its program reads to decide how to draw. A seat
 * born on `xterm-color` paints in 16 colours even though the attach pipe carries truecolor
 * (`pty/Lifecycle.kt:1221-1253`).
 *
 * They are defaults: a caller's own `TERM` or `COLORTERM` wins, unless that `TERM` names no terminal (the Kotlin
 * daemon let any `TERM` win; this is where the two part). `dumb`, or an empty value, describes where the
 * caller's own output goes, a pipe or a tool's shell, and is carried along with the rest of its environment.
 * The seat's PTY is a full terminal whoever started it. A program told otherwise draws no styles, and a seat's
 * screen is read by its styles: a dim suggestion in the input box would read as text someone typed, and hold
 * back every message sent to the seat.
 */

const SEAT_TERMINAL_NAME = "xterm-256color";
const NO_TERMINAL = "dumb";
const DEFAULT_TERMINAL_ENV: readonly (readonly [string, string])[] = [
  ["TERM", SEAT_TERMINAL_NAME],
  ["COLORTERM", "truecolor"],
];

/** The seat's environment over the terminal's defaults: the caller's entries win, but a `TERM` that names none. */
function seatTerminalEnv(env: Readonly<Record<string, string>>): Record<string, string> {
  const given = Object.entries(env).filter(
    ([name, value]) => name !== "TERM" || (value !== "" && value !== NO_TERMINAL),
  );
  return Object.fromEntries([...DEFAULT_TERMINAL_ENV, ...given]);
}

export { SEAT_TERMINAL_NAME, seatTerminalEnv };
