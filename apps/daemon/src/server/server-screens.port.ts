import type {
  NoScreen,
  RawPaintState,
  ScreenActivity,
  ScreenCapture,
  ScreenPaintOptions,
  ScreenText,
  SnapshotRow,
  ViewportPaint,
} from "#features/screen/screen.types.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/**
 * What the server needs from screens: the frame `readScreen` answers from, one paint of a
 * viewport attach, and the revision watch that repaints viewports when the screen was written
 * even though its text hash did not move (a cursor-only move, a recolor, a mode flip, a
 * synchronized-update flush). Submit's text-hash lane is separate and never touches this watch.
 * The server compares `sinceHash` opaquely itself and renders the hash to hex at the boundary,
 * so the port never parses a hash.
 */
export interface ServerScreens {
  inputModes(seat: SeatName): string | undefined;
  /** The raw display state, or none while the engine holds a synchronized update. */
  rawPaintState(seat: SeatName): RawPaintState | undefined;
  sizeOf(seat: SeatName): GridSize | undefined;
  capture(seat: SeatName, lines: number): Result<ScreenCapture, NoScreen>;
  readFrame(seat: SeatName): Result<ScreenText, NoScreen>;
  /** The frame's cells with their styles, which `readStyledScreen` renders. */
  readCells(seat: SeatName): Result<readonly SnapshotRow[], NoScreen>;
  paint(seat: SeatName, viewport: GridSize, options?: ScreenPaintOptions): Result<ViewportPaint, NoScreen>;
  /**
   * Calls the listener with the seat's new revision after every turn its screen was written.
   * Viewport streams watch; returns the unwatch. Watching a seat with no screen watches
   * nothing.
   */
  watchRevision(seat: SeatName, onRevision: (revision: number) => void): () => void;
  /** When the seat's screen opened and its program last drew; none with no screen. */
  activityOf(seat: SeatName): ScreenActivity | undefined;
}
