import type { PipeProcessWindow } from "@seatd/protocol/pipe-stream.types";

/*
 * The options of a program with windows, which the launcher shows as `--tty` shows a terminal: `--window`, and how.
 * Each of the other two asks for the windows too, as `--tty-size` asks for a terminal.
 */

const DEFAULT_FPS = 5;
const MAX_FPS = 60;
const WHOLE = /^[1-9]\d?$/u;
const WITH_VALUE = 2;

interface WindowOptions {
  /** Set when the program's windows are to be shown, and not what it writes to its output. */
  window?: PipeProcessWindow;
}

/** Takes one of these options, and answers how many words it was. */
function takeWindowOption(
  taken: WindowOptions,
  { word, value }: { readonly word: string; readonly value: string | undefined },
): "usage" | 1 | typeof WITH_VALUE | undefined {
  const asked = taken.window ?? { fps: DEFAULT_FPS, hasAccessibility: false };
  if (word === "--window") {
    taken.window = asked;
    return 1;
  }
  if (word === "--accessibility") {
    taken.window = { ...asked, hasAccessibility: true };
    return 1;
  }
  if (word !== "--fps") {
    return undefined;
  }
  if (value === undefined || !WHOLE.test(value) || Number(value) > MAX_FPS) {
    return "usage";
  }
  taken.window = { ...asked, fps: Number(value) };
  return WITH_VALUE;
}

export type { WindowOptions };
export { takeWindowOption };
