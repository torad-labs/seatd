import { dlopen, type Pointer, ptr } from "bun:ffi";

// Read just the live PTY grid. The standalone pipe doesn't need the daemon's
// screen package or the rest of the drawing ABI. Open the selected library
// only when the native owner actually needs a terminal.
const CREATE = "sd_new";
const FREE = "sd_free";
const FEED = "sd_feed";
const FRAME = "sd_frame";
const CURSOR = "sd_cursor";
const DEADLINE = "sd_sync_deadline_ms";
const REPLIES = "sd_take_replies";
const SYNC_END = "sd_take_sync_end";
const CURSOR_RADIX = 65_536;
const NO_DEADLINE = -1;
const symbols = {
  [CURSOR]: { args: ["ptr"], returns: "u32" },
  [DEADLINE]: { args: ["ptr"], returns: "i32" },
  [REPLIES]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
  [CREATE]: { args: ["u32", "u32", "u32"], returns: "ptr" },
  [FREE]: { args: ["ptr"], returns: "void" },
  [FEED]: { args: ["ptr", "ptr", "u64"], returns: "u32" },
  [FRAME]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
} as const;
const INITIAL_BYTES = 65_536;
const FAILED = 0xff_ff_ff_ff;

const synchronized = {
  ...symbols,
  [SYNC_END]: { args: ["ptr", "u8", "ptr", "u64"], returns: "u64" },
} as const;
function load(
  path: string,
): ReturnType<typeof dlopen<typeof synchronized>> | ReturnType<typeof dlopen<typeof symbols>> {
  try {
    return dlopen(path, synchronized);
  } catch (error) {
    if (error instanceof TypeError && error.message.startsWith(`Symbol "${SYNC_END}" not found`)) {
      return dlopen(path, symbols);
    }
    throw error;
  }
}

class TerminalView {
  private readonly library: ReturnType<typeof load>;
  private screen: Pointer | undefined;
  private buffer = new Uint8Array(INITIAL_BYTES);

  constructor({ cols, rows, libraryPath }: { cols: number; rows: number; libraryPath: string | undefined }) {
    if (!(libraryPath !== undefined)) {
      throw new Error("Terminal library not configured");
    }
    this.library = load(libraryPath);
    const screen = this.library.symbols.sd_new(cols, rows, 0);
    if (typeof screen !== "number" || screen === 0) {
      this.library.close();
      throw new Error("Terminal creation failed");
    }
    this.screen = screen;
  }

  feed(bytes: Uint8Array): boolean {
    if (this.screen === undefined || bytes.length === 0) {
      return false;
    }
    const damage = this.library.symbols.sd_feed(this.screen, ptr(bytes), bytes.length);
    if (damage === FAILED) {
      throw new Error("Terminal update failed");
    }
    return damage !== 0;
  }

  cursor(): { x: number; y: number } {
    const packed = this.library.symbols.sd_cursor(this.address());
    if (packed === FAILED) {
      throw new Error("Terminal cursor failed");
    }
    return { x: packed % CURSOR_RADIX, y: Math.floor(packed / CURSOR_RADIX) };
  }

  get canTakeSyncEnd(): boolean {
    return SYNC_END in this.library.symbols;
  }

  get isSynchronizing(): boolean {
    const deadline = this.library.symbols.sd_sync_deadline_ms(this.address());
    if (deadline < NO_DEADLINE) {
      throw new Error("Terminal deadline failed");
    }
    return deadline !== NO_DEADLINE;
  }

  takeReplies(): string {
    if (!(SYNC_END in this.library.symbols)) {
      return "";
    }
    const screen = this.address();
    const decoder = new TextDecoder();
    let replies = "";
    for (;;) {
      const size = Number(this.library.symbols.sd_take_replies(screen, ptr(this.buffer), this.buffer.length));
      if (size > this.buffer.length) {
        throw new Error("Terminal replies failed");
      }
      replies += decoder.decode(this.buffer.subarray(0, size), { stream: size === this.buffer.length });
      if (size < this.buffer.length) {
        return replies;
      }
    }
  }

  takeSyncEnd(last: number): Uint8Array | undefined {
    if (!(SYNC_END in this.library.symbols)) {
      return;
    }
    const screen = this.address();
    const read = this.library.symbols.sd_take_sync_end;
    const size = Number(read(screen, last, null, 0));
    if (!Number.isSafeInteger(size)) {
      throw new Error("Terminal synchronized update failed");
    }
    if (size === 0) {
      return;
    }
    const result = new Uint8Array(size);
    const actual = Number(read(screen, last, ptr(result), size));
    if (actual === 0) {
      return;
    }
    if (actual !== size) {
      throw new Error("Terminal synchronized update changed");
    }
    return result;
  }

  private address(): Pointer {
    if (this.screen === undefined) {
      throw new Error("Terminal closed");
    }
    return this.screen;
  }
  frame(): string {
    if (this.isSynchronizing) {
      return "";
    }
    return this.committedFrame();
  }

  // A pending update has not changed the committed grid. Only the
  // renderer may compare that grid across a feed, never a key writer.
  committedFrame(): string {
    const pointer = this.address();
    const read = (): number =>
      Number(this.library.symbols.sd_frame(pointer, ptr(this.buffer), this.buffer.length));
    let size = read();
    if (!Number.isSafeInteger(size)) {
      throw new Error("Terminal frame failed");
    }
    if (size > this.buffer.length) {
      this.buffer = new Uint8Array(size);
      size = read();
      if (size > this.buffer.length) {
        throw new Error("Terminal frame changed");
      }
    }
    return new TextDecoder().decode(this.buffer.subarray(0, size));
  }

  [Symbol.dispose](): void {
    if (this.screen !== undefined) {
      this.library.symbols.sd_free(this.screen);
      this.library.close();
      this.screen = undefined;
    }
  }
}

export { TerminalView };
