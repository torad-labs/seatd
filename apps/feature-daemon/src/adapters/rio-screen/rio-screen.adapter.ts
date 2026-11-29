import { findScreenLibrary, RioScreen } from "@seatd/screen-engine";
import type { RioScreenCell, RioScreenCellStyle } from "@seatd/screen-engine/rio-screen.types";
import { screenLibraryLookupOf } from "@seatd/screen-engine/rio-screen-library";
import type {
  CellStyle,
  CursorPosition,
  FeedOutcome,
  ScreenCapture,
  ScreenHash,
  SnapshotCell,
  SnapshotRow,
  TerminalModes,
  TickOutcome,
} from "#features/screen/screen.types.ts";
import type { ScreenEngine, ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";

function toCellStyle(style: RioScreenCellStyle): CellStyle {
  return { ...style };
}

function toSnapshotCell(cell: RioScreenCell): SnapshotCell {
  return { chars: cell.text, width: cell.width, style: toCellStyle(cell.style) };
}

/**
 * Spread, not an explicit `undefined`: `exactOptionalPropertyTypes` tells an absent option and one set
 * to undefined apart, and the engine's defaults belong to the engine.
 */
function scrollbackOption(scrollback: number | undefined): { readonly scrollback?: number } {
  if (scrollback === undefined) {
    return {};
  }
  return { scrollback };
}

function libraryPathOption(libraryPath: string | undefined): { readonly libraryPath?: string } {
  if (libraryPath === undefined) {
    return {};
  }
  return { libraryPath };
}

/**
 * `ScreenEngineFactory` over `@seatd/screen-engine`, the Rust crate around rio-vt reached through
 * `bun:ffi` (07-adapters.md, rio-screen). One `RioScreen` is one screen in native memory; the
 * library is opened once per process, by the package, and the path comes from config.
 *
 * The adapter is a translation and nothing more: it renames `RioScreen.mode` to the port's `modes`,
 * turns the engine's damage flag into a `FeedOutcome`, passes its tick through as a `TickOutcome`,
 * maps the cursor's x and y to the port's col and row, and renames each snapshot cell's `text` to
 * the port's `chars`. Everything expensive stays on the other side of the boundary.
 *
 * The factory opens the library when it is made, so a daemon without one fails at start, where
 * its root builds the factory before the socket binds, and never on its first spawn.
 */
export interface RioScreenFactoryOptions {
  /** Where `libseatd_screen.so` is, the only place looked. `undefined` looks beside a compiled executable, or in the source tree when run from source. */
  readonly libraryPath: string | undefined;
  /** Lines kept above the viewport. `undefined` uses 10,000 retained rows. */
  readonly scrollback: number | undefined;
}

export function createRioScreenEngineFactory(options: RioScreenFactoryOptions): ScreenEngineFactory {
  // Throws with the one place looked and dlopen's reason, which is the reason the daemon gives.
  findScreenLibrary(screenLibraryLookupOf(options.libraryPath));
  return {
    create: (size: GridSize): ScreenEngine => {
      const screen = new RioScreen({
        cols: size.cols,
        rows: size.rows,
        ...scrollbackOption(options.scrollback),
        ...libraryPathOption(options.libraryPath),
      });
      return {
        feed: (bytes: Uint8Array): FeedOutcome => ({ isDamaged: screen.feed(bytes) }),
        hash: (): ScreenHash => screen.hash(),
        frame: (): string => screen.frame(),
        capture: (lines: number): ScreenCapture => screen.capture(lines),
        cells: (): SnapshotRow[] =>
          screen.cells().map((row) => row.map((cell): SnapshotCell => toSnapshotCell(cell))),
        pen: (): CellStyle => toCellStyle(screen.pen()),
        takeReplies: (): Uint8Array => screen.takeReplies(),
        resize: (next: GridSize): void => {
          screen.resize(next.cols, next.rows);
        },
        cursor: (): CursorPosition => {
          const position = screen.cursor();
          return { col: position.x, row: position.y };
        },
        modes: (): TerminalModes => screen.mode(),
        inputModes: (): string => screen.inputModes(),
        syncDeadlineMs: (): number | undefined => screen.syncDeadlineMs(),
        tick: (): TickOutcome => screen.tick(),
        [Symbol.dispose]: (): void => {
          screen[Symbol.dispose]();
        },
      };
    },
  };
}
