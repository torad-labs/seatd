import { findScreenLibrary, RioScreen } from "@seatd/screen-engine";
import type {
  RioScreenCell,
  RioScreenCellStyle,
  RioScreenCheckpointCursor,
} from "@seatd/screen-engine/rio-screen.types";
import { screenLibraryLookupOf } from "@seatd/screen-engine/rio-screen-library";
import type {
  CellStyle,
  CursorPosition,
  FeedOutcome,
  ScreenCapture,
  ScreenCheckpointCursor,
  ScreenCheckpointState,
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

function toCheckpointCursor(cursor: RioScreenCheckpointCursor): ScreenCheckpointCursor {
  return { col: cursor.x, row: cursor.y, isWrapPending: cursor.isWrapPending, pen: toCellStyle(cursor.pen) };
}

function toSnapshotRows(rows: readonly (readonly RioScreenCell[])[]): SnapshotRow[] {
  return rows.map((row) => row.map((cell): SnapshotCell => toSnapshotCell(cell)));
}

function toCheckpointState(screen: RioScreen): ScreenCheckpointState {
  const report = screen.checkpoint();
  let primary: ScreenCheckpointState["primary"];
  if (report.primary !== undefined) {
    primary = {
      cursor: toCheckpointCursor(report.primary.cursor),
      cells: toSnapshotRows(report.primary.cells),
    };
  }
  return {
    isRedrawable: report.isRedrawable,
    isAutowrap: report.isAutowrap,
    isOriginMode: report.isOriginMode,
    isInsertMode: report.isInsertMode,
    scrollRegion: report.scrollRegion,
    cursor: toCheckpointCursor(report.cursor),
    savedCursor: toCheckpointCursor(report.savedCursor),
    pending: report.pending,
    history: report.history,
    primary,
  };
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
 * `bun:ffi` (docs/architecture.md, rio-screen). One `RioScreen` is one screen in native memory; the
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
        cells: (): SnapshotRow[] => toSnapshotRows(screen.cells()),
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
        checkpointState: (): ScreenCheckpointState => toCheckpointState(screen),
        syncDeadlineMs: (): number | undefined => screen.syncDeadlineMs(),
        tick: (): TickOutcome => screen.tick(),
        [Symbol.dispose]: (): void => {
          screen[Symbol.dispose]();
        },
      };
    },
  };
}
