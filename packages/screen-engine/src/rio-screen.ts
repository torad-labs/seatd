// bun:ffi binding over libseatd_screen: one native rio-vt screen per RioScreen, with bytes and integers across the ABI.
import type { Pointer } from "bun:ffi";
import type {
  RioScreenCapture,
  RioScreenCellRow,
  RioScreenCellStyle,
  RioScreenCheckpoint,
  RioScreenOptions,
  RioScreenTick,
  ScreenCursor,
  ScreenLibraryLookup,
  ScreenMode,
} from "./rio-screen.types.ts";
import { decodeCells, decodeCheckpoint, decodePen } from "./rio-screen-cells.ts";
import { type NativeScreenApi, NativeScreenPanicError, openLibrary } from "./rio-screen-ffi.ts";
import { screenLibraryLookupOf } from "./rio-screen-library.ts";

// Bits of sd_mode.
const MODE_ALTERNATE_SCREEN = 1;
const MODE_CURSOR_VISIBLE = 2;
const MODE_BRACKETED_PASTE = 4;

// sd_cursor packs x into the low 16 bits and y into the high 16, so a grid side cannot pass 16 bits.
const MAX_GRID_SIDE = 0xff_ff;
const MAX_SCROLLBACK = 0xff_ff_ff_ff;
const CURSOR_FIELD_MASK = 0xff_ff;
const CURSOR_Y_SHIFT = 16;

// sd_sync_deadline_ms answers this when no synchronized update is buffered.
const NO_SYNC_DEADLINE = -1;

// Bits of sd_tick.
const TICK_FLUSHED = 1;
const TICK_DAMAGED = 2;

const INITIAL_BUFFER_BYTES = 65_536;
const CAPTURE_BUFFER_BYTES = 131_073;
const MAX_CAPTURE_LINES = 10_000;
const DEFAULT_SCROLLBACK_LINES = 10_000;
const CHECKPOINT_BUFFER_HEADROOM = 1.25;
const NO_BYTES = new Uint8Array(0);
const decoder = new TextDecoder();
const requireGridSide = (label: string, value: number): void => {
  if (!Number.isInteger(value) || value < 1 || value > MAX_GRID_SIDE) {
    throw new RangeError(`${label} must be an integer from 1 to ${MAX_GRID_SIDE}, got ${value}`);
  }
};
const requireScrollback = (value: number): void => {
  if (!Number.isInteger(value) || value < 0 || value > MAX_SCROLLBACK) {
    throw new RangeError(`scrollback must be an integer from 0 to ${MAX_SCROLLBACK}, got ${value}`);
  }
};

const joinBytes = (parts: readonly Uint8Array[], total: number): Uint8Array => {
  const [only] = parts;
  if (only === undefined) {
    return NO_BYTES;
  }
  if (parts.length === 1) {
    return only;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

/** Opens exactly the configured, compiled or source library path, or names that path and dlopen's failure. */
export const findScreenLibrary = (lookup: ScreenLibraryLookup): string => openLibrary(lookup).path;

export class RioScreen implements Disposable {
  readonly #native: NativeScreenApi;
  #screen: Pointer | undefined;
  #state: "live" | "poisoned" = "live";
  #buffer = new Uint8Array(INITIAL_BUFFER_BYTES);

  constructor(options: RioScreenOptions) {
    const { cols, rows } = options;
    const scrollback = options.scrollback ?? DEFAULT_SCROLLBACK_LINES;
    requireGridSide("cols", cols);
    requireGridSide("rows", rows);
    requireScrollback(scrollback);
    this.#native = openLibrary(screenLibraryLookupOf(options.libraryPath)).api;
    const created = this.#native.create({ cols, rows, scrollback });
    if (typeof created !== "number" || created === 0) {
      throw new Error("the screen engine could not create a screen");
    }
    this.#screen = created;
  }

  /** Feeds PTY bytes. True means the visible text may have changed; false means hash() is unchanged. */
  feed(bytes: Uint8Array): boolean {
    const screen = this.#live();
    if (bytes.length === 0) {
      return false;
    }
    return this.#runNative(screen, (ptr) => this.#native.feed(ptr, bytes) === 1);
  }

  /** Feeds PTY bytes and always marks the text changed. The reference path for benchmarks. */
  feedNoDamage(bytes: Uint8Array): void {
    const screen = this.#live();
    if (bytes.length === 0) {
      return;
    }
    this.#runNative(screen, (ptr) => this.#native.feedNoDamage(ptr, bytes));
  }

  /** FNV-1a over the UTF-16 code units of frame(). The library rebuilds it only after damage. */
  hash(): number {
    return this.#call((screen) => this.#native.hash(screen));
  }

  /** The visible rows, each without trailing spaces, joined by newlines, with a final newline. */
  frame(): string {
    return this.#call((screen) => {
      let length = this.#native.frame(screen, this.#buffer);
      if (length > this.#buffer.length) {
        this.#buffer = new Uint8Array(length);
        length = this.#native.frame(screen, this.#buffer);
      }
      return decoder.decode(this.#buffer.subarray(0, length));
    });
  }

  /** Plain text of the newest physical rows, including scrollback, bounded to 128 KiB UTF-8. */
  capture(lines = 1000): RioScreenCapture {
    if (!Number.isInteger(lines) || lines < 1 || lines > MAX_CAPTURE_LINES) {
      throw new RangeError(`capture lines must be an integer from 1 to ${MAX_CAPTURE_LINES}`);
    }
    if (this.#buffer.length < CAPTURE_BUFFER_BYTES) {
      this.#buffer = new Uint8Array(CAPTURE_BUFFER_BYTES);
    }
    return this.#call((screen) => {
      const length = this.#native.capture(screen, {
        lines,
        buffer: this.#buffer.subarray(0, CAPTURE_BUFFER_BYTES),
      });
      return { text: decoder.decode(this.#buffer.subarray(1, length)), isTruncated: this.#buffer[0] === 1 };
    });
  }

  /** Visible cells and resolved styles for viewport paint; a paint reads one snapshot, never the chunk path. */
  cells(): RioScreenCellRow[] {
    return this.#call((screen) => {
      let length = this.#native.cells(screen, this.#buffer);
      if (length > this.#buffer.length) {
        this.#buffer = new Uint8Array(length);
        length = this.#native.cells(screen, this.#buffer);
      }
      return decodeCells(this.#buffer.subarray(0, length));
    });
  }

  /** Canonical SGR pen at the active cursor, including setters no visible cell carries. */
  pen(): RioScreenCellStyle {
    return this.#call((screen) =>
      decodePen(this.#buffer.subarray(0, this.#native.pen(screen, this.#buffer))),
    );
  }

  /** Drains replies in order: cursor position, device attributes, modes and cell/character sizes; OSC 4/10/11/12 colors
   * use the program's values or xterm's default theme; CSI 14 t reports zero pixels for this headless screen. */
  takeReplies(): Uint8Array {
    return this.#call((screen) => {
      const parts: Uint8Array[] = [];
      let total = 0;
      let count = this.#native.takeReplies(screen, this.#buffer);
      while (count > 0) {
        parts.push(this.#buffer.slice(0, count));
        total += count;
        if (count < this.#buffer.length) {
          break;
        }
        count = this.#native.takeReplies(screen, this.#buffer);
      }
      return joinBytes(parts, total);
    });
  }

  resize(cols: number, rows: number): void {
    requireGridSide("cols", cols);
    requireGridSide("rows", rows);
    this.#call((screen) => this.#native.resize(screen, { cols, rows }));
  }

  cursor(): ScreenCursor {
    const packed = this.#call((screen) => this.#native.cursor(screen));
    return { x: packed & CURSOR_FIELD_MASK, y: packed >>> CURSOR_Y_SHIFT };
  }

  mode(): ScreenMode {
    const bits = this.#call((screen) => this.#native.mode(screen));
    return {
      isAlternateScreen: (bits & MODE_ALTERNATE_SCREEN) !== 0,
      isCursorVisible: (bits & MODE_CURSOR_VISIBLE) !== 0,
      isBracketedPaste: (bits & MODE_BRACKETED_PASTE) !== 0,
    };
  }

  /** Query-free setters that restore canonical keyboard, mouse, focus and paste input modes. */
  inputModes(): string {
    return this.#call((screen) =>
      decoder.decode(this.#buffer.subarray(0, this.#native.inputModes(screen, this.#buffer))),
    );
  }

  /** The state a redraw cannot read from cells, cursor, modes or pen, and the bytes the parser is part way through. */
  checkpoint(): RioScreenCheckpoint {
    return this.#call((screen) => {
      let length = this.#native.checkpoint(screen, this.#buffer);
      if (length > this.#buffer.length) {
        // History grows between reads, so keep room for it: a second read costs as much as the first.
        this.#buffer = new Uint8Array(Math.ceil(length * CHECKPOINT_BUFFER_HEADROOM));
        length = this.#native.checkpoint(screen, this.#buffer);
      }
      return decodeCheckpoint(this.#buffer.subarray(0, length));
    });
  }

  /** Milliseconds (rounded up) until a buffered DECSET 2026 update is due, 0 when due, undefined when none.
   * The engine checks only on feed: the caller arms a timer after feeding and calls tick() when it fires. */
  syncDeadlineMs(): number | undefined {
    const left = this.#call((screen) => this.#native.syncDeadlineMs(screen));
    if (left === NO_SYNC_DEADLINE) {
      return undefined;
    }
    return left;
  }

  /** Flushes a due synchronized update; its text and replies then become observable. */
  tick(): RioScreenTick {
    const bits = this.#call((screen) => this.#native.tick(screen));
    return { isFlushed: (bits & TICK_FLUSHED) !== 0, isDamaged: (bits & TICK_DAMAGED) !== 0 };
  }

  /** Frees the native screen. Calling it again does nothing; every other method then throws. */
  [Symbol.dispose](): void {
    if (this.#screen === undefined) {
      return;
    }
    this.#native.free(this.#screen);
    this.#screen = undefined;
  }

  #live(): Pointer {
    if (this.#screen === undefined) {
      throw new Error("the screen is disposed");
    }
    if (this.#state === "poisoned") {
      throw new Error("the screen engine is poisoned after a native panic");
    }
    return this.#screen;
  }

  #call<Result>(run: (screen: Pointer) => Result): Result {
    return this.#runNative(this.#live(), run);
  }

  #runNative<Result>(screen: Pointer, run: (ptr: Pointer) => Result): Result {
    try {
      return run(screen);
    } catch (error) {
      if (error instanceof NativeScreenPanicError) {
        this.#state = "poisoned";
      }
      throw error;
    }
  }
}
