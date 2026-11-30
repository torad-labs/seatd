import { cellSafe } from "../style/cells.policy.ts";
import { glyphsOf } from "../style/glyphs.policy.ts";
import type { Look } from "../style/look.policy.ts";
import type { Output } from "./cli-environment.types.ts";

/** How often the spinner turns and its elapsed time is redrawn. */
const FRAME_MS = 100;
const MS_PER_SECOND = 1000;
const ESC = "\u001b";
/** Back to the line's start, and the line erased: where each frame is drawn, and how the spinner is cleared. */
const OVER_LINE = `\r${ESC}[2K`;

const CLOSED_ERR_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "EBADF",
  "EIO",
  "ECONNRESET",
  "ENOTTY",
  "ENXIO",
  "ENODEV",
  "ERR_STREAM_DESTROYED",
]);
const CLOSED_ERR_MESSAGE = /^(?:EPIPE|EBADF|EIO|ECONNRESET|ENOTTY|ENXIO|ENODEV|ERR_STREAM_DESTROYED)\b/u;

function isTerminalDrawRefusal(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    CLOSED_ERR_CODES.has(error.code)
  ) {
    return true;
  }
  return error instanceof Error && CLOSED_ERR_MESSAGE.test(error.message);
}

const NO_SPINNER: Spinner = Object.freeze({
  say: (): void => undefined,
  stop: (): Promise<void> => Promise.resolve(),
});

/**
 * Starts a spinner on standard error with the time elapsed and what it waits on, where standard error is a terminal
 * that can draw over its line. In a pipe, under `--json`, or on a sink that cannot draw, nothing is drawn at all.
 */
export function startSpinner(input: {
  readonly output: Output;
  readonly look: Look;
  readonly isJson: boolean;
  readonly text: string;
  now(): number;
}): Spinner {
  const { output, look } = input;
  const draw = output.drawErr?.bind(output);
  if (draw === undefined || !look.isLive || input.isJson) {
    return NO_SPINNER;
  }
  const frames = glyphsOf(look).spinner;
  const started = input.now();
  let text = cellSafe(input.text);
  let turn = 0;
  let drawing = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | undefined;
  // A spinner is decoration: a draw standard error refuses because the terminal went away stops the drawing,
  // the frames already queued behind it included, and never fails the command it waits on. Unexpected errors rethrow.
  let isRefused = false;
  const drawAfter = (line: string): void => {
    drawing = drawing
      .then((): Promise<void> | undefined => {
        if (!isRefused) {
          return draw(line);
        }
        return undefined;
      })
      .catch((error: unknown): void => {
        clearInterval(timer);
        if (isTerminalDrawRefusal(error)) {
          isRefused = true;
          return;
        }
        throw error;
      });
  };
  const frame = (): void => {
    const elapsed = ((input.now() - started) / MS_PER_SECOND).toFixed(1);
    const glyph = frames[turn % frames.length] ?? "";
    turn += 1;
    drawAfter(`${OVER_LINE}${glyph} ${elapsed}s ${text}`);
  };
  frame();
  timer = setInterval(frame, FRAME_MS);
  return {
    say: (next: string): void => {
      text = cellSafe(next);
    },
    stop: async (): Promise<void> => {
      clearInterval(timer);
      drawAfter(OVER_LINE);
      await drawing;
    },
  };
}

/** A spinner a waiting command turns: told what it waits on, and stopped, its line cleared, before the verdict. */
export interface Spinner {
  /** What the spinner says it waits on from the next frame on, as the state a message has reached. */
  say(text: string): void;
  /** Stops the spinner and clears its line, settled once the line is clear. */
  stop(): Promise<void>;
}
