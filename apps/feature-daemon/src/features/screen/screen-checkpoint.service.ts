import { CSI } from "@seatd/screen-engine/terminal-style";
import { replayEndSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenDrawing, ScreenReplay } from "./screen.types.ts";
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
    isTruncated: false,
  };
  runtime.screens.set(seat, entry);
  return entry;
}

/**
 * Bytes that leave the screen's retained scrollback in the scrollback of a blank screen of the same size, and the
 * cursor at its first row. Each history row is printed and the screen then scrolled blank, so the rows go into
 * history as the program's output sent them. Clearing the printed rows with `CSI 2 J` instead would push them into
 * history too, and repeat the visible rows in it. The rows are the engine's own bounded history, not a clipped
 * public capture, so a capture of the rebuilt screen is as truncated as the original's. Only the text survives:
 * history keeps no styles.
 */
function scrollbackOf(history: readonly string[], rows: number): string {
  if (history.length === 0) {
    return "";
  }
  const scrolled = history.map((line) => `${line}\r\n`).join("");
  return `${scrolled}${"\r\n".repeat(rows - 1)}${CSI}H`;
}

/**
 * A drawing of the screen for a checkpoint, between chunks, or undefined when none is true to the screen. A screen
 * holding a synchronized update gives none, since bytes it was fed are not drawn yet; one that lost output gives
 * none, since it would claim a fidelity it lacks; one the parser is inside a string of, or holding a character
 * set or tab stops no redraw can say, gives none, since the next bytes would act differently on the rebuilt
 * screen. The holder then keeps the raw replay, and the next checkpoint tries again. A sequence or character
 * the parser is part way through is drawn after the screen, so the output that follows finishes it.
 */
export function drawScreen(runtime: ScreenRuntime, seat: SeatName): ScreenDrawing | undefined {
  const entry = runtime.screens.get(seat);
  if (entry === undefined || entry.isTruncated || entry.engine.syncDeadlineMs() !== undefined) {
    return undefined;
  }
  const state = entry.engine.checkpointState();
  if (!state.isRedrawable) {
    return undefined;
  }
  const modes = entry.engine.modes();
  const drawing = renderCheckpoint(
    {
      frame: entry.engine.frame(),
      cells: entry.engine.cells(),
      grid: entry.size,
      cursor: state.cursor,
      modes,
    },
    state,
  );
  const screen = `${scrollbackOf(state.history, entry.size.rows)}${drawing}`;
  const redraw = encoder.encode(screen + entry.engine.inputModes());
  const bytes = new Uint8Array(redraw.length + state.pending.length);
  bytes.set(redraw);
  bytes.set(state.pending, redraw.length);
  return {
    screen: bytes,
    size: { ...entry.size },
    revision: entry.revision,
  };
}

/**
 * Opens the seat's screen rebuilt from a replay, or rebuilds the one open in place, so its watchers
 * and waiters stay. Nothing of the replay reaches the seat's observers as output: they hear the new
 * frame's hash and revision, as after any change. A replay the holder cut (`isTruncated`) builds a screen that
 * reads as truncated and draws no checkpoint. If feeding the replay throws, logs and falls back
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
  // Only a whole replay makes the screen whole: one the holder cut, or one that fails below, leaves it incomplete.
  entry.isTruncated = replay.isTruncated === true;
  try {
    feedReplay(entry, replay);
  } catch (error) {
    runtime.logger.error("replaying a seat's screen failed; falling back to a clean screen", {
      seat,
      error: String(error),
    });
    entry.isTruncated = true;
    replaceWithFreshEngine(runtime, entry, replayEndSize(replay));
  }
  armSyncDeadline(runtime, entry);
  markRevisionDirty(runtime, seat);
  markDirty(runtime, seat);
}

/**
 * Resets a seat's open screen engine in place at its current size, preserving watchers and waiters. What the seat drew
 * before is gone from it, so it reads as truncated and draws no checkpoint until a whole replay rebuilds it.
 */
export function resetScreen(runtime: ScreenRuntime, seat: SeatName): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  // Marked first: when no new engine can be made, the old one stays, and what it holds is incomplete too.
  entry.isTruncated = true;
  replaceWithFreshEngine(runtime, entry, entry.size);
  markRevisionDirty(runtime, seat);
  markDirty(runtime, seat);
}
