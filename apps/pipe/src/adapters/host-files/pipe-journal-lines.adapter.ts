import { closeSync, readSync } from "node:fs";
import { MAX_PIPE_V2_LINE_BYTES, parsePipeStreamV2Line } from "@seatd/protocol/pipe-stream-v2";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { openPrivateReadSync } from "./private-record.adapter.ts";

const LINE_FEED = 0x0a;
/** One read. A longer line grows the window until it fits. */
const WINDOW_BYTES = 262_144;

interface PlacedFrame {
  readonly frame: PipeStreamV2Frame;
  /** Where its line ends in the file. */
  readonly end: number;
}

/** Reads whole lines of one file from a position, a window at a time. Stops at the first line that is not a frame. */
function* framesOfFile(path: string, from: number): Generator<PlacedFrame, void> {
  const fd = openPrivateReadSync(path);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let window = new Uint8Array(WINDOW_BYTES);
    let held = 0;
    let position = from;
    for (;;) {
      const count = readSync(fd, window, held, window.byteLength - held, position + held);
      held += count;
      let start = 0;
      for (
        let end = window.subarray(0, held).indexOf(LINE_FEED);
        end !== -1;
        end = window.subarray(0, held).indexOf(LINE_FEED, start)
      ) {
        const parsed = parsePipeStreamV2Line(window.subarray(start, end), decoder);
        if (!parsed.ok) {
          return;
        }
        start = end + 1;
        yield { frame: parsed.value, end: position + start };
      }
      window.copyWithin(0, start, held);
      held -= start;
      position += start;
      if (count === 0) {
        return;
      }
      if (held === window.byteLength) {
        if (held >= MAX_PIPE_V2_LINE_BYTES) {
          return;
        }
        const grown = new Uint8Array(window.byteLength * 2);
        grown.set(window);
        window = grown;
      }
    }
  } finally {
    closeSync(fd);
  }
}

/** Whether a whole line stands at a position of a file, whatever is in it. */
function hasLineAfter(path: string, from: number): boolean {
  const fd = openPrivateReadSync(path);
  try {
    const window = new Uint8Array(WINDOW_BYTES);
    let position = from;
    for (;;) {
      const count = readSync(fd, window, 0, window.byteLength, position);
      if (count === 0) {
        return false;
      }
      if (window.subarray(0, count).includes(LINE_FEED)) {
        return true;
      }
      position += count;
    }
  } finally {
    closeSync(fd);
  }
}

export { framesOfFile, hasLineAfter };
