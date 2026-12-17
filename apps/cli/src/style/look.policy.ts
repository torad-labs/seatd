import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import type { Environment, StreamFacts } from "../cli/cli-environment.types.ts";

/** A locale whose character set is UTF-8, as `C.UTF-8`, `en_US.utf8` or `UTF-8` name it. */
const UTF8_LOCALE = /utf-?8/iu;

/** A count of columns as `COLUMNS` holds one: digits only. */
const DIGITS = /^\d+$/u;

function isSet(value: string | undefined): value is string {
  return value !== undefined && value !== "";
}

/** The locale that decides the character set, as POSIX picks it: LC_ALL, then LC_CTYPE, then LANG. */
function isUtf8Locale(env: Environment): boolean {
  const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find(isSet);
  return locale !== undefined && UTF8_LOCALE.test(locale);
}

/** `SEATD_ASCII=1` asks for ASCII glyphs whatever the locale; `0` or empty does not. */
function isAsciiAsked(env: Environment): boolean {
  const ascii = env[SEATD_VARIABLE.ascii.current];
  return isSet(ascii) && ascii !== "0";
}

/** `NO_COLOR` turns color off when it is set and not empty (no-color.org); `TERM=dumb` draws none either. */
function isColorAllowed(env: Environment): boolean {
  return !isSet(env.NO_COLOR) && env.TERM !== "dumb";
}

function isColorDrawn(input: {
  readonly env: Environment;
  readonly choice: ColorChoice;
  readonly isTty: boolean;
}): boolean {
  switch (input.choice) {
    case "always":
      return true;
    case "never":
      return false;
    default:
      return input.isTty && isColorAllowed(input.env);
  }
}

/** A positive whole number of columns, or undefined for anything else. */
function columnsOf(text: string | undefined): number | undefined {
  if (text === undefined || !DIGITS.test(text)) {
    return undefined;
  }
  const columns = Number(text);
  if (columns <= 0) {
    return undefined;
  }
  return columns;
}

/**
 * A terminal is as wide as it says; a pipe is cut only when `COLUMNS` says how wide its reader is. A
 * terminal that reports no width falls back on `COLUMNS` too.
 */
function widthOf(env: Environment, stream: StreamFacts): number | undefined {
  if (stream.isTty && stream.columns !== undefined && stream.columns > 0) {
    return stream.columns;
  }
  return columnsOf(env.COLUMNS);
}

/** What `--color` asks for: decide by the stream, color everywhere, or color nowhere. */
export type ColorChoice = "auto" | "always" | "never";

export const COLOR_CHOICES: readonly ColorChoice[] = ["auto", "always", "never"];

/**
 * How one output stream is drawn. Color goes only to a person's terminal unless asked for; the glyphs go
 * the same way to a terminal and a pipe, as ASCII where the locale cannot show them; and only a stream of
 * known width cuts its lines.
 */
export interface Look {
  /** Color and emphasis are drawn. */
  readonly isColor: boolean;
  /** Boxes, trees, bars and marks are drawn with ASCII characters. */
  readonly isAscii: boolean;
  /** The cells a line may take, or undefined where nothing cuts a line. */
  readonly width: number | undefined;
  /** The stream is a terminal that can draw over its last line, where a spinner may be drawn. */
  readonly isLive: boolean;
}

/** The look of each of the two streams a command prints on. */
export interface Looks {
  readonly out: Look;
  readonly err: Look;
}

/** A look with no color, Unicode glyphs and no width: what a caller that knows nothing of its streams gets. */
export const PLAIN_LOOK: Look = Object.freeze({
  isColor: false,
  isAscii: false,
  width: undefined,
  isLive: false,
});

export const PLAIN_LOOKS: Looks = Object.freeze({ out: PLAIN_LOOK, err: PLAIN_LOOK });

/** How one stream is drawn, from the environment, the `--color` choice and what the stream is. */
export function lookOf(input: {
  readonly env: Environment;
  readonly choice: ColorChoice;
  readonly stream: StreamFacts;
}): Look {
  const { env, choice, stream } = input;
  return {
    isColor: isColorDrawn({ env, choice, isTty: stream.isTty }),
    isAscii: isAsciiAsked(env) || !isUtf8Locale(env),
    width: widthOf(env, stream),
    isLive: stream.isTty && env.TERM !== "dumb",
  };
}
