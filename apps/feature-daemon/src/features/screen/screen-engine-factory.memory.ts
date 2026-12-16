import type { GridSize } from "#kernel/grid-size.ts";
import { contentHash } from "./content-hash.policy.ts";
import { renderInputModes } from "./memory-input-modes.memory.ts";
import type { ScreenState } from "./memory-screen-grid.memory.ts";
import { createScreenState, renderFrame, resizeScreen, snapshotGrid } from "./memory-screen-grid.memory.ts";
import { parse, releaseEndedUpdate } from "./memory-screen-parser.memory.ts";
import {
  type CellStyle,
  type CursorPosition,
  DEFAULT_CELL_STYLE,
  type FeedOutcome,
  type ScreenCapture,
  type ScreenCheckpointCursor,
  type ScreenCheckpointState,
  type ScreenHash,
  type SnapshotRow,
  type TerminalModes,
  type TickOutcome,
} from "./screen.types.ts";
import { boundedCapture, boundedHistory } from "./screen-capture.policy.ts";
import type { ScreenEngine, ScreenEngineFactory } from "./screen-engine-factory.port.ts";

const NOTHING_FLUSHED: TickOutcome = { isFlushed: false, isDamaged: false };

const encoder = new TextEncoder();

/**
 * What this double reports as the time left on a buffered synchronized update. The native engine
 * measures the real deadline from when the update opened; a double with no clock of its own states
 * the whole window and flushes whenever the service ticks it, which is the contract the service is
 * written against (`packages/screen-engine/src/rio-screen.ts`, syncDeadlineMs).
 */
const SYNC_DEADLINE_MS: number = 150;

function assertLive(state: ScreenState): void {
  if (state.isDisposed) {
    throw new Error("the screen is disposed");
  }
}

function takeDamage(state: ScreenState): boolean {
  const frame = renderFrame(state);
  const isDamaged = frame !== state.lastFrame;
  state.lastFrame = frame;
  return isDamaged;
}

/** Text arriving while no update is held is parsed, and one that begins an update starts holding the rest. */
function feedText(state: ScreenState, text: string): void {
  if (state.held === undefined) {
    parse(state, text);
    if (state.isSyncBegun) {
      state.held = "";
    }
    return;
  }
  state.held += text;
  releaseEndedUpdate(state);
}

function drainReplies(state: ScreenState): Uint8Array {
  // A query held in a synchronized update is not parsed yet, so it has no reply until it flushes.
  if (state.replies.length === 0) {
    return new Uint8Array(0);
  }
  const drained = state.replies.join("");
  state.replies = [];
  return encoder.encode(drained);
}

function flushHeldUpdate(state: ScreenState): TickOutcome {
  const { held } = state;
  if (held === undefined) {
    return NOTHING_FLUSHED;
  }
  state.held = undefined;
  state.isSyncBegun = false;
  if (held.length === 0) {
    return NOTHING_FLUSHED;
  }
  parse(state, held);
  state.isSyncBegun = false;
  return { isFlushed: true, isDamaged: takeDamage(state) };
}

/**
 * What this double knows of the state a redraw needs: a cursor past the last column is a wrap pending, the
 * text of an unfinished escape is what the parser is part way through, and it holds no saved cursor, scroll
 * region, pen or primary screen under the alternate one, so a redraw of those is as plain as the double is.
 */
function checkpointStateOf(state: ScreenState): ScreenCheckpointState {
  const isWrapPending = state.cursor.col >= state.cols;
  const cursor: ScreenCheckpointCursor = {
    col: Math.min(state.cursor.col, state.cols - 1),
    row: state.cursor.row,
    isWrapPending,
    pen: { ...DEFAULT_CELL_STYLE },
  };
  return {
    isRedrawable: true,
    isAutowrap: true,
    isOriginMode: false,
    isInsertMode: false,
    scrollRegion: { top: 0, bottom: state.rows },
    cursor,
    savedCursor: { ...cursor, col: 0, row: 0, isWrapPending: false },
    pending: encoder.encode(state.pendingEscape),
    history: boundedHistory(state.history),
    primary: undefined,
  };
}

/** The reads: each checks the screen is live, then answers from the state. */
function readsOf(
  state: ScreenState,
): Pick<
  ScreenEngine,
  | "hash"
  | "frame"
  | "capture"
  | "cells"
  | "pen"
  | "cursor"
  | "modes"
  | "inputModes"
  | "checkpointState"
  | "syncDeadlineMs"
> {
  return {
    capture: (lines: number): ScreenCapture => {
      assertLive(state);
      const rows = state.lastFrame.slice(0, -1).split("\n");
      if (state.modes.isAlternateScreen) {
        return boundedCapture(rows, lines);
      }
      return boundedCapture([...state.history, ...rows], lines);
    },
    hash: (): ScreenHash => {
      assertLive(state);
      return contentHash(state.lastFrame);
    },
    frame: (): string => {
      assertLive(state);
      return state.lastFrame;
    },
    cells: (): SnapshotRow[] => {
      assertLive(state);
      return snapshotGrid(state);
    },
    pen: (): CellStyle => {
      assertLive(state);
      return { ...DEFAULT_CELL_STYLE };
    },
    cursor: (): CursorPosition => {
      assertLive(state);
      return { col: state.cursor.col, row: state.cursor.row };
    },
    modes: (): TerminalModes => {
      assertLive(state);
      return { ...state.modes };
    },
    inputModes: (): string => {
      assertLive(state);
      return renderInputModes(state.inputModes);
    },
    checkpointState: (): ScreenCheckpointState => {
      assertLive(state);
      return checkpointStateOf(state);
    },
    syncDeadlineMs: (): number | undefined => {
      assertLive(state);
      if (state.held === undefined) {
        return undefined;
      }
      return SYNC_DEADLINE_MS;
    },
  };
}

/** The operations that change the screen, the replies it owes, or its life. */
function writesOf(
  state: ScreenState,
  decoder: TextDecoder,
): Pick<ScreenEngine, "feed" | "takeReplies" | "resize" | "tick" | typeof Symbol.dispose> {
  return {
    feed: (bytes: Uint8Array): FeedOutcome => {
      assertLive(state);
      feedText(state, decoder.decode(bytes, { stream: true }));
      return { isDamaged: takeDamage(state) };
    },
    takeReplies: (): Uint8Array => {
      assertLive(state);
      return drainReplies(state);
    },
    resize: (next: GridSize): void => {
      assertLive(state);
      resizeScreen(state, next);
    },
    tick: (): TickOutcome => {
      assertLive(state);
      return flushHeldUpdate(state);
    },
    [Symbol.dispose]: (): void => {
      state.isDisposed = true;
    },
  };
}

/**
 * A real terminal screen in JavaScript, for the screen service's own tests. It is not a mock: it
 * parses what it is fed, keeps a grid, answers cursor-position queries and reports damage the way
 * the native engine does. It understands the subset the daemon's own tests need: text, `\r`, `\n`,
 * backspace, tab, CSI cursor moves, erase, DSR, and the alternate-screen, cursor-visibility and
 * bracketed-paste modes. Any other escape sequence, string sequences such as OSC and DCS included,
 * is consumed and ignored, as a terminal does with a sequence it has no meaning for. It parses no
 * SGR styling, so every cell keeps the default style, and it answers no color or size query; the
 * native engine answers those in production.
 *
 * Two things it does as rio-vt does, because the service is written against them. A sequence split
 * across feeds is carried into the next feed, as a parser's state is. A synchronized update
 * (DECSET 2026) is held the native way: the rest of the chunk that begins it is parsed at once, and
 * every later chunk is kept unparsed, so its text, cursor moves, modes and queries all wait, until a
 * chunk ends the update or the service ticks it. A chunk that ends one update and begins another
 * releases what came before the new begin and holds the rest, as rio-vt does. What it leaves out:
 * the clock, since the native engine flushes at a real 150 ms deadline and this double flushes
 * whenever it is ticked, and the legacy DCS form of the begin and end, which rio-vt also takes.
 *
 * `screen-engine-factory.contract.ts` is the behavior both engines share. This double's test and
 * the rio-screen adapter's integration test both run it.
 */

export function createMemoryScreenEngine(size: GridSize): ScreenEngine {
  const state = createScreenState(size);
  return { ...readsOf(state), ...writesOf(state, new TextDecoder()) };
}

export function createMemoryScreenEngineFactory(): ScreenEngineFactory {
  return { create: (size: GridSize): ScreenEngine => createMemoryScreenEngine(size) };
}
