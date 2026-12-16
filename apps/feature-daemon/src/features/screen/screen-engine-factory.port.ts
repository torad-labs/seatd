import type { GridSize } from "#kernel/grid-size.ts";
import type {
  CellStyle,
  CursorPosition,
  FeedOutcome,
  ScreenCapture,
  ScreenCheckpointState,
  ScreenHash,
  SnapshotRow,
  TerminalModes,
  TickOutcome,
} from "./screen.types.ts";

/**
 * One terminal screen, parsed and held outside JavaScript. The screen service makes one per seat on
 * spawn and disposes it when the seat's screen closes (04-dependency-injection.md, per-seat objects).
 *
 * Bytes stay bytes: `feed` takes what the PTY delivered, and text is produced only by `frame`, when a
 * client asks for it (10-hot-path-and-performance.md).
 */
export interface ScreenEngine extends Disposable {
  feed(bytes: Uint8Array): FeedOutcome;
  /** FNV-1a over the frame's UTF-16 code units. Rebuilt only after damage, so an unchanged read is free. */
  hash(): ScreenHash;
  /** The visible rows, each right-trimmed, joined by newlines, with a trailing newline. */
  frame(): string;
  /** Newest physical rows, including retained scrollback, bounded to 128 KiB of plain UTF-8 text. */
  capture(lines: number): ScreenCapture;
  /**
   * The visible cells with their text, terminal widths and resolved styles, for the viewport
   * paint. One entry per visible cell, row-major, grid-sized. The plain frame stays the source
   * for readScreen and hashing; the paint reads this, once per paint, never on the chunk path.
   * Every viewport stream on a seat paints once in each turn the seat was written.
   */
  cells(): SnapshotRow[];
  /** The canonical active SGR pen, including a setter that no visible cell carries. */
  pen(): CellStyle;
  /**
   * The answers to the terminal queries the fed bytes contained, in query order, for the seat's
   * own process. The native engine answers cursor position, device attributes, mode reports, the
   * cell and character sizes, the text area in pixels as zero pixels, and the palette, foreground,
   * background and cursor colors, from what the program set or @xterm/headless's default theme
   * (07-adapters.md, rio-screen). A query held in a synchronized update is answered when it flushes.
   */
  takeReplies(): Uint8Array;
  resize(size: GridSize): void;
  cursor(): CursorPosition;
  modes(): TerminalModes;
  /** Query-free setters for the current keyboard, mouse, focus and paste input state. */
  inputModes(): string;
  /**
   * The state a redraw of this screen needs that the cells, modes and pen do not carry, and the bytes
   * the parser is part way through. Reading changes nothing. A checkpoint built from it, and then fed
   * what follows the bytes this screen has parsed, must match this screen parsing them straight.
   */
  checkpointState(): ScreenCheckpointState;
  /**
   * Milliseconds until a buffered synchronized update is due to flush, 0 once it is due, and
   * `undefined` when none is buffered. A program that opens a synchronized update and then goes
   * quiet leaves one buffered, and the engine checks its deadline only when it is next fed, so the
   * screen service arms a timer for this long and calls `tick` when it fires.
   */
  syncDeadlineMs(): number | undefined;
  /**
   * Flushes a synchronized update whose deadline has passed, as the next feed would. Answers
   * `isFlushed` false when it parsed nothing: before the deadline, with nothing held, or when the
   * update ended in a later chunk and left the timer nothing to do.
   */
  tick(): TickOutcome;
}

/** How the screen service makes a screen without knowing which engine implements it. */
export interface ScreenEngineFactory {
  create(size: GridSize): ScreenEngine;
}
