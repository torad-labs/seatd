import { dlopen, type Pointer, ptr } from "bun:ffi";

// Read just the live PTY grid. The standalone pipe doesn't need the daemon's
// screen package or the rest of the drawing ABI. Open the selected library
// only when the native owner actually needs a terminal.
const CREATE = "sd_new";
const FREE = "sd_free";
const FEED = "sd_feed";
const FRAME = "sd_frame";
const symbols = {
  [CREATE]: { args: ["u32", "u32", "u32"], returns: "ptr" },
  [FREE]: { args: ["ptr"], returns: "void" },
  [FEED]: { args: ["ptr", "ptr", "u64"], returns: "u32" },
  [FRAME]: { args: ["ptr", "ptr", "u64"], returns: "u64" },
} as const;
const load = (path: string): ReturnType<typeof dlopen<typeof symbols>> => dlopen(path, symbols);
const INITIAL_BYTES = 65_536;
const FAILED = 0xff_ff_ff_ff;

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

  feed(bytes: Uint8Array): void {
    if (this.screen === undefined || bytes.length === 0) {
      return;
    }
    if (this.library.symbols.sd_feed(this.screen, ptr(bytes), bytes.length) === FAILED) {
      throw new Error("Terminal update failed");
    }
  }

  private address(): Pointer | undefined {
    return this.screen;
  }
  frame(): string {
    const pointer = this.address();
    if (pointer === undefined) {
      throw new Error("Terminal closed");
    }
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
