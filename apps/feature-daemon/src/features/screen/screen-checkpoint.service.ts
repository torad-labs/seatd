import { CSI } from "@seatd/screen-engine/terminal-style";
import { replayEndSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenDrawing, ScreenReplay } from "./screen.types.ts";
import { MAX_CAPTURE_LINES } from "./screen-capture.policy.ts";
import { renderCheckpoint } from "./screen-checkpoint.policy.ts";
import {
  armSyncDeadline,
  markDirty,
  markRevisionDirty,
  type ScreenEntry,
  type ScreenRuntime,
} from "./screen-runtime.service.ts";

/*
 * The screen's side of the terminal holder (20-terminal-holder.md section 5): a checkpoint that redraws
 * a seat's screen, so the holder's replay stays short, and a screen rebuilt from the holder's replay.
 */

const encoder = new TextEncoder();

/** Feeds the replay to the entry's new engine in order, its replies dropped: those queries were answered when first read. */
function feedReplay(entry: ScreenEntry, replay: ScreenReplay): void {
  for (const step of replay.steps) {
    if (step.kind === "output") {
      entry.engine.feed(step.bytes);
      entry.engine.takeReplies();
    } else {
      entry.engine.resize(step.size);
      entry.size = step.size;
    }
  }
}

function disposeEngineSafely(runtime: ScreenRuntime, seat: SeatName, engine: ScreenEntry["engine"]): void {
  try {
    engine[Symbol.dispose]();
  } catch (error) {
    runtime.logger.warn("disposing a replaced screen engine threw", { seat, error });
  }
}

function installEngine(
  runtime: ScreenRuntime,
  entry: ScreenEntry,
  options: {
    readonly previous: ScreenEntry["engine"];
    readonly next: ScreenEntry["engine"];
    readonly size: ScreenEntry["size"];
  },
): void {
  entry.engine = options.next;
  entry.size = { cols: options.size.cols, rows: options.size.rows };
  entry.openedAt = runtime.clock.now();
  entry.lastOutputAt = undefined;
  disposeEngineSafely(runtime, entry.seat, options.previous);
}

/** Replaces an open screen's engine with a clean one at `size`, preserving watchers and waiters. */
function replaceWithFreshEngine(
  runtime: ScreenRuntime,
  entry: ScreenEntry,
  size: ScreenEntry["size"],
): ScreenEntry {
  if (entry.syncTimer !== undefined) {
    runtime.clock.clearTimer(entry.syncTimer);
    entry.syncTimer = undefined;
  }
  installEngine(runtime, entry, { previous: entry.engine, next: runtime.engines.create(size), size });
  return entry;
}

/** The seat's open screen with a new engine at the replay's size, its sync timer and old engine let go. */
function replacedEngine(runtime: ScreenRuntime, entry: ScreenEntry, replay: ScreenReplay): ScreenEntry {
  return replaceWithFreshEngine(runtime, entry, replay.size);
}

/** A new screen for the seat at the replay's size. */
function openedEntry(runtime: ScreenRuntime, seat: SeatName, replay: ScreenReplay): ScreenEntry {
  const entry: ScreenEntry = {
    seat,
    openedAt: runtime.clock.now(),
    lastOutputAt: undefined,
    engine: runtime.engines.create(replay.size),
    size: replay.size,
    lastHash: undefined,
    revision: 0,
    syncTimer: undefined,
    waiters: new Set(),
    revisionListeners: new Set(),
  };
  runtime.screens.set(seat, entry);
  return entry;
}

/**
 * A drawing of the screen for a checkpoint, between chunks. A screen holding a synchronized update
 * gives none, since bytes it was fed are not drawn yet: the next checkpoint takes it.
 */
export function drawScreen(runtime: ScreenRuntime, seat: SeatName): ScreenDrawing | undefined {
  const entry = runtime.screens.get(seat);
  if (entry === undefined || entry.engine.syncDeadlineMs() !== undefined) {
    return undefined;
  }
  const drawing = renderCheckpoint({
    frame: entry.engine.frame(),
    cells: entry.engine.cells(),
    grid: entry.size,
    cursor: entry.engine.cursor(),
    modes: entry.engine.modes(),
  });
  let screen = drawing;
  if (!entry.engine.modes().isAlternateScreen) {
    const captured = entry.engine.capture(MAX_CAPTURE_LINES).text;
    const history = captured.slice(0, -1).replaceAll("\n", "\r\n");
    // Render retained text first, then clear only the visible display before painting styled cells.
    // CSI 2 J preserves the scrollback just reconstructed; CSI 3 J would erase it.
    screen = `${history}${CSI}2J${CSI}H${drawing}`;
  }
  return {
    screen: encoder.encode(screen + entry.engine.inputModes()),
    size: { ...entry.size },
    pen: entry.engine.pen(),
    revision: entry.revision,
  };
}

/**
 * Opens the seat's screen rebuilt from a replay, or rebuilds the one open in place, so its watchers
 * and waiters stay. Nothing of the replay reaches the seat's observers as output: they hear the new
 * frame's hash and revision, as after any change. If feeding the replay throws, logs and falls back
 * to a clean screen at the size the replay ends at, its last resize's else `replay.size`, which is the
 * terminal's size, so one corrupt replay never crashes startup or handover.
 */
export function restoreScreen(
  runtime: ScreenRuntime,
  rebuild: { readonly seat: SeatName; readonly replay: ScreenReplay },
): void {
  const { seat, replay } = rebuild;
  const open = runtime.screens.get(seat);
  let entry: ScreenEntry;
  if (open === undefined) {
    entry = openedEntry(runtime, seat, replay);
  } else {
    entry = replacedEngine(runtime, open, replay);
  }
  try {
    feedReplay(entry, replay);
  } catch (error) {
    runtime.logger.error("replaying a seat's screen failed; falling back to a clean screen", {
      seat,
      error: String(error),
    });
    replaceWithFreshEngine(runtime, entry, replayEndSize(replay));
  }
  armSyncDeadline(runtime, entry);
  markRevisionDirty(runtime, seat);
  markDirty(runtime, seat);
}

/** Resets a seat's open screen engine in place at its current size, preserving watchers and waiters. */
export function resetScreen(runtime: ScreenRuntime, seat: SeatName): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  replaceWithFreshEngine(runtime, entry, entry.size);
  markRevisionDirty(runtime, seat);
  markDirty(runtime, seat);
}
