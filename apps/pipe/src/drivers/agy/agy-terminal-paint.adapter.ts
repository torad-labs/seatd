import type { NativeTerminal } from "../../composition/platform.ts";
import type { TerminalOwner } from "./agy-terminal-owner.types.ts";

type Screen = ReturnType<typeof NativeTerminal>;

function feedRange(screen: Screen, bytes: Uint8Array, start: number, end: number = bytes.length): void {
  if (start < end) {
    screen.feed(bytes.subarray(start, end));
  }
}

const syncPrefix = "\x1b[?2026";
const syncAnswer = "\x1b[?2026;2$y";

// The start must end a feed. Rio holds only subsequent bytes. A split
// prefix is only a candidate, validated by the terminal parser itself.
function* syncBoundaries(bytes: Uint8Array): Generator<[number, number]> {
  const text = new TextDecoder("latin1").decode(bytes);
  for (const [i, last] of bytes.entries()) {
    if (
      (text[i] === "h" || text[i] === "l") &&
      syncPrefix.endsWith(text.slice(Math.max(0, i - syncPrefix.length), i))
    ) {
      yield [i, last];
    }
  }
}

/**
 * Feeds what AGY drew. True when the screen is then one AGY finished drawing. Only the explicit end of a
 * synchronized update gives its held bytes to the screen as a finished drawing: one the terminal let go of by a
 * timeout or an overflow is not read as one.
 */
function feedTerminal(screen: Screen, bytes: Uint8Array): boolean {
  if (!screen.canTakeSyncEnd) {
    screen.feed(bytes);
    return true;
  }
  let start = 0;
  for (const [at, last] of syncBoundaries(bytes)) {
    const held = screen.isSynchronizing;
    feedRange(screen, bytes, start, at);
    const update = screen.takeSyncEnd(last);
    if (update === undefined) {
      screen.feed(bytes.subarray(at, at + 1));
      if (held && !screen.isSynchronizing) {
        feedRange(screen, bytes, at + 1);
        return false;
      }
    } else {
      screen.feed(update);
    }
    start = at + 1;
  }
  const held = screen.isSynchronizing;
  feedRange(screen, bytes, start);
  return !held;
}

/** Puts what AGY drew on the screen and answers its question about synchronized output. True when the screen can
 * be read: it shows a drawing AGY finished. */
function paintTerminal(connection: TerminalOwner, screen: Screen, bytes: Uint8Array): boolean {
  const isDrawn = feedTerminal(screen, bytes);
  const replies = screen.takeReplies();
  if (connection.term) {
    for (
      let i = replies.indexOf(syncAnswer);
      i >= 0;
      i = replies.indexOf(syncAnswer, i + syncAnswer.length)
    ) {
      connection.put(syncAnswer);
    }
  }
  return isDrawn && !screen.isSynchronizing;
}

export { paintTerminal };
