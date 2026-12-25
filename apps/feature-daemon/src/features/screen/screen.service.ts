import type { Clock } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  NoScreen,
  RawPaintState,
  ScreenCapture,
  ScreenDrawing,
  ScreenHash,
  ScreenPaintOptions,
  ScreenReplay,
  ScreenText,
  SnapshotRow,
  ViewportPaint,
  WaitFailure,
  WaitOptions,
} from "./screen.types.ts";
import { DEFAULT_CAPTURE_LINES } from "./screen-capture.policy.ts";
import { captureScreen, freezeScreen } from "./screen-capture.service.ts";
import { drawScreen, resetScreen, restoreScreen } from "./screen-checkpoint.service.ts";
import type { ScreenEngineFactory } from "./screen-engine-factory.port.ts";
import type { ScreenEvents } from "./screen-events.port.ts";
import {
  armSyncDeadline,
  closeScreen,
  createScreenRuntime,
  markDirty,
  markRevisionDirty,
  type ScreenRuntime,
  waitForScreenChange,
} from "./screen-runtime.service.ts";
import type { SeatReplies } from "./seat-replies.port.ts";
import { paintViewport } from "./viewport.policy.ts";

const NO_BYTES = new Uint8Array(0);

function openScreen(runtime: ScreenRuntime, seat: SeatName, size: GridSize): void {
  if (runtime.screens.has(seat)) {
    throw new Error(`a screen is already open for seat ${seat}`);
  }
  runtime.frozen.delete(seat);
  runtime.screens.set(seat, {
    seat,
    openedAt: runtime.clock.now(),
    lastOutputAt: undefined,
    engine: runtime.engines.create(size),
    size,
    lastHash: undefined,
    revision: 0,
    syncTimer: undefined,
    waiters: new Set(),
    revisionListeners: new Set(),
    isTruncated: false,
  });
}

function feedScreen(runtime: ScreenRuntime, seat: SeatName, chunk: Uint8Array): Uint8Array {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    // A chunk can arrive after the seat settled and its screen closed. The legacy drops it too
    // (`events/SeatAttach.kt:469`); it is logged because a steady stream of these means the
    // screen was closed while the process still ran.
    runtime.logger.warn("chunk for a seat with no screen", { seat, bytes: chunk.length });
    return NO_BYTES;
  }
  if (chunk.length === 0) {
    return NO_BYTES;
  }
  entry.lastOutputAt = runtime.clock.now();
  const outcome = entry.engine.feed(chunk);
  // Drained on every chunk, not only a damaging one: a cursor-position, device-attribute or
  // color query produces a reply without changing a cell, and a seat whose query goes
  // unanswered waits for it (10-hot-path-and-performance.md).
  const owed = entry.engine.takeReplies();
  runtime.events.output(seat, chunk);
  // The revision moves on every written chunk, damaged or not: a cursor-only move leaves the
  // text frame alone, so damage alone would never notify the viewport watching it.
  markRevisionDirty(runtime, seat);
  if (outcome.isDamaged) {
    markDirty(runtime, seat);
  }
  armSyncDeadline(runtime, entry);
  return owed;
}

function resizeScreen(runtime: ScreenRuntime, seat: SeatName, size: GridSize): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    runtime.logger.warn("resize for a seat with no screen", { seat });
    return;
  }
  entry.engine.resize(size);
  entry.size = size;
  // A reflow changes the frame whatever the engine reports, so the hash is re-read this turn.
  markRevisionDirty(runtime, seat);
  markDirty(runtime, seat);
}

function readScreenFrame(runtime: ScreenRuntime, seat: SeatName): Result<ScreenText, NoScreen> {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return err({ kind: "noScreen", seat });
  }
  return ok({ frame: entry.engine.frame(), hash: entry.engine.hash() });
}

function readScreenCells(runtime: ScreenRuntime, seat: SeatName): Result<readonly SnapshotRow[], NoScreen> {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return err({ kind: "noScreen", seat });
  }
  return ok(entry.engine.cells());
}

function markScreenTruncated(runtime: ScreenRuntime, seat: SeatName): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  entry.isTruncated = true;
}

function paintScreen(
  runtime: ScreenRuntime,
  seat: SeatName,
  viewport: GridSize,
  options: ScreenPaintOptions | undefined,
): Result<ViewportPaint, NoScreen> {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return err({ kind: "noScreen", seat });
  }
  return ok(
    paintViewport(
      {
        frame: entry.engine.frame(),
        cells: entry.engine.cells(),
        grid: entry.size,
        cursor: entry.engine.cursor(),
        modes: entry.engine.modes(),
        inputModes: entry.engine.inputModes(),
      },
      viewport,
      options,
    ),
  );
}

function watchScreenRevision(
  runtime: ScreenRuntime,
  seat: SeatName,
  onRevision: (revision: number) => void,
): () => void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return () => undefined;
  }
  entry.revisionListeners.add(onRevision);
  let isWatching = true;
  return () => {
    if (isWatching) {
      isWatching = false;
      entry.revisionListeners.delete(onRevision);
    }
  };
}

/**
 * One screen per live seat, parsed by the engine and never by JavaScript.
 *
 * The chunk path is synchronous and allocation-free in the steady state: feed the engine, drain the
 * replies the engine owes the seat's own process, hand the chunk to the events feature, and mark the
 * seat dirty. The frame's hash is read once per event-loop turn for every dirty seat, through
 * `Clock.defer`, because rebuilding a frame per chunk costs more than parsing one
 * (10-hot-path-and-performance.md).
 */
export interface ScreenServiceDeps {
  readonly engines: ScreenEngineFactory;
  readonly events: ScreenEvents;
  /** Where a deadline flush's query answers go, since no `feed` call is there to return them. */
  readonly replies: SeatReplies;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface ScreenService {
  /** Query-free input state for raw attach after its bounded replay. */
  inputModes(seat: SeatName): string | undefined;
  rawPaintState(seat: SeatName): RawPaintState | undefined;
  capture(seat: SeatName, lines?: number): Result<ScreenCapture, NoScreen>;
  /** A copy of the canonical grid, without flushing, painting or resizing the screen. */
  sizeOf(seat: SeatName): GridSize | undefined;
  /** Epoch timestamps of this screen's observation lifetime and last actual PTY output. */
  activityOf(
    seat: SeatName,
  ): { readonly openedAt: number; readonly lastOutputAt: number | undefined } | undefined;
  /** Opens a seat's screen at its spawn grid. Opening one twice for the same live seat is a bug. */
  open(seat: SeatName, size: GridSize): void;
  /** Feeds one PTY chunk and returns the replies the engine owes that seat's process. */
  feed(seat: SeatName, chunk: Uint8Array): Uint8Array;
  resize(seat: SeatName, size: GridSize): void;
  /**
   * Replaces the seat's screen engine in place at its current size, preserving watchers and waiters. What it had drawn
   * is lost, so the screen is then marked as `markTruncated` marks it.
   */
  reset(seat: SeatName): void;
  /** Closes and disposes a seat's screen, and drops what `freeze` kept of it. Closing an absent one does nothing. */
  close(seat: SeatName): void;
  /**
   * Closes and disposes a seat's screen as its process ends, keeping the text it held for `capture` until `close`.
   * Every other read of the seat answers no screen, as after a close. Freezing an absent screen does nothing.
   */
  freeze(seat: SeatName): void;
  /**
   * Says the terminal produced output this screen never received. Its captures read as truncated and it draws
   * no checkpoint, which would claim a fidelity it lacks, until a whole replay rebuilds it (`restore`).
   * Marking a seat with no screen does nothing.
   */
  markTruncated(seat: SeatName): void;
  /** Whether the seat's screen is marked as missing output (`markTruncated`, `reset`); false for a seat with no screen. */
  isIncomplete(seat: SeatName): boolean;
  /**
   * Bytes that redraw the seat's screen as it stands, and finish what the parser is part way through, for the
   * terminal holder's checkpoint (20-terminal-holder.md section 5). Undefined when it has no screen, holds a
   * synchronized update, lost output, or is in a state no redraw can say; the holder then keeps the raw replay.
   */
  checkpoint(seat: SeatName): ScreenDrawing | undefined;
  /**
   * Opens the seat's screen rebuilt from a replay, or rebuilds the open one in place. The engine's
   * replies to queries inside the replay are dropped, and none of it is published as output. A replay
   * marked truncated builds a screen marked truncated; a whole one clears the mark.
   */
  restore(seat: SeatName, replay: ScreenReplay): void;
  /**
   * The frame and its hash, read together. The server answers `readScreen` from it, comparing the
   * caller's hex `sinceHash` itself, as the legacy does after building the frame
   * (`server/Dispatch.kt:1007-1014`). The submit feature reads its input line from this text.
   */
  readFrame(seat: SeatName): Result<ScreenText, NoScreen>;
  /**
   * The frame's cells, row for row, with their text and styles. The submit feature reads them to tell
   * a harness's dim placeholder from typed text, and only when the box holds text of its shape.
   */
  readCells(seat: SeatName): Result<readonly SnapshotRow[], NoScreen>;
  /** Resolves when the frame's hash differs from `sinceHash`, or fails at the deadline. */
  waitForChange(seat: SeatName, options: WaitOptions): Promise<Result<ScreenHash, WaitFailure>>;
  /** One complete paint of the seat's screen, cropped to a client's viewport. */
  paint(seat: SeatName, viewport: GridSize, options?: ScreenPaintOptions): Result<ViewportPaint, NoScreen>;
  /**
   * Calls the listener with the seat's new revision after every turn its screen was written,
   * even when the text hash did not move: a cursor-only move, a recolor or a mode flip changes
   * the required paint without publishing a hash (`events/SeatAttach.kt:604-606` bumps the
   * revision per batch and publishes the hash only when it moved). Viewport streams watch;
   * submit's `waitForChange` lane stays hash-based. Returns the unwatch. Watching a seat with
   * no screen watches nothing, and closing the seat drops its watchers.
   */
  watchRevision(seat: SeatName, onRevision: (revision: number) => void): () => void;
}

export function createScreenService(deps: ScreenServiceDeps): ScreenService {
  const runtime = createScreenRuntime(deps);
  return {
    inputModes: (seat: SeatName): string | undefined => runtime.screens.get(seat)?.engine.inputModes(),
    rawPaintState: (seat: SeatName): RawPaintState | undefined => {
      const entry = runtime.screens.get(seat);
      if (entry === undefined || entry.engine.syncDeadlineMs() !== undefined) {
        return undefined;
      }
      const { engine, size } = entry;
      return { size: { ...size }, pen: engine.pen(), isAlternateScreen: engine.modes().isAlternateScreen };
    },
    sizeOf: (seat: SeatName): GridSize | undefined => {
      const entry = runtime.screens.get(seat);
      if (entry === undefined) {
        return undefined;
      }
      return { ...entry.size };
    },
    capture: (seat: SeatName, lines = DEFAULT_CAPTURE_LINES): Result<ScreenCapture, NoScreen> =>
      captureScreen(runtime, { seat, lines }),
    activityOf: (
      seat: SeatName,
    ): { readonly openedAt: number; readonly lastOutputAt: number | undefined } | undefined => {
      const entry = runtime.screens.get(seat);
      if (entry === undefined) {
        return undefined;
      }
      return { openedAt: entry.openedAt, lastOutputAt: entry.lastOutputAt };
    },
    open: (seat: SeatName, size: GridSize): void => {
      openScreen(runtime, seat, size);
    },
    feed: (seat: SeatName, chunk: Uint8Array): Uint8Array => feedScreen(runtime, seat, chunk),
    resize: (seat: SeatName, size: GridSize): void => {
      resizeScreen(runtime, seat, size);
    },
    reset: (seat: SeatName): void => {
      resetScreen(runtime, seat);
    },
    close: (seat: SeatName): void => {
      closeScreen(runtime, seat);
    },
    freeze: (seat: SeatName): void => freezeScreen(runtime, seat),
    markTruncated: (seat: SeatName): void => {
      markScreenTruncated(runtime, seat);
    },
    isIncomplete: (seat: SeatName): boolean => runtime.screens.get(seat)?.isTruncated === true,
    checkpoint: (seat: SeatName): ScreenDrawing | undefined => drawScreen(runtime, seat),
    restore: (seat: SeatName, replay: ScreenReplay): void => {
      restoreScreen(runtime, { seat, replay });
    },
    readFrame: (seat: SeatName): Result<ScreenText, NoScreen> => readScreenFrame(runtime, seat),
    readCells: (seat: SeatName): Result<readonly SnapshotRow[], NoScreen> => readScreenCells(runtime, seat),
    waitForChange: (seat: SeatName, options: WaitOptions): Promise<Result<ScreenHash, WaitFailure>> =>
      waitForScreenChange(runtime, seat, options),
    paint: (
      seat: SeatName,
      viewport: GridSize,
      options?: ScreenPaintOptions,
    ): Result<ViewportPaint, NoScreen> => paintScreen(runtime, seat, viewport, options),
    watchRevision: (seat: SeatName, onRevision: (revision: number) => void): (() => void) =>
      watchScreenRevision(runtime, seat, onRevision),
  };
}
