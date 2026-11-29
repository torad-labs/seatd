import { CSI } from "@seatd/screen-engine/terminal-style";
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

/** The seat's open screen with a new engine at the replay's size, its sync timer and old engine let go. */
function replacedEngine(runtime: ScreenRuntime, entry: ScreenEntry, replay: ScreenReplay): ScreenEntry {
  if (entry.syncTimer !== undefined) {
    runtime.clock.clearTimer(entry.syncTimer);
    entry.syncTimer = undefined;
  }
  entry.engine[Symbol.dispose]();
  entry.engine = runtime.engines.create(replay.size);
  entry.size = replay.size;
  entry.openedAt = runtime.clock.now();
  entry.lastOutputAt = undefined;
  return entry;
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
 * frame's hash and revision, as after any change.
 */
export function restoreScreen(
  runtime: ScreenRuntime,
  rebuild: { readonly seat: SeatName; readonly replay: ScreenReplay },
): void {
  const { seat, replay } = rebuild;
  const open = runtime.screens.get(seat);
  if (open === undefined) {
    feedReplay(openedEntry(runtime, seat, replay), replay);
  } else {
    feedReplay(replacedEngine(runtime, open, replay), replay);
  }
  const entry = runtime.screens.get(seat);
  if (entry !== undefined) {
    armSyncDeadline(runtime, entry);
  }
  markRevisionDirty(runtime, seat);
  markDirty(runtime, seat);
}
