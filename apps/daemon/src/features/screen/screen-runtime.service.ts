import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenCapture, ScreenHash, WaitFailure, WaitOptions } from "./screen.types.ts";
import type { ScreenEngine, ScreenEngineFactory } from "./screen-engine-factory.port.ts";
import type { ScreenEvents } from "./screen-events.port.ts";
import type { SeatReplies } from "./seat-replies.port.ts";

/** Hands a waiter its result and takes it out of play: off the entry's list, its deadline timer cleared. */
function releaseWaiter(
  runtime: ScreenRuntime,
  entry: ScreenEntry,
  waiter: Waiter,
  result: Result<ScreenHash, WaitFailure>,
): void {
  entry.waiters.delete(waiter);
  if (waiter.timer !== undefined) {
    runtime.clock.clearTimer(waiter.timer);
  }
  waiter.settle(result);
}

function wake(runtime: ScreenRuntime, entry: ScreenEntry, hash: ScreenHash): void {
  for (const waiter of [...entry.waiters]) {
    if (waiter.sinceHash !== hash) {
      releaseWaiter(runtime, entry, waiter, ok(hash));
    }
  }
}

function bumpRevision(runtime: ScreenRuntime, seat: SeatName): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  entry.revision += 1;
  for (const listener of [...entry.revisionListeners]) {
    try {
      listener(entry.revision);
    } catch (error) {
      runtime.logger.error("a screen revision listener threw", { seat, error });
    }
  }
}

function publishHash(runtime: ScreenRuntime, seat: SeatName): void {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  let hash: ScreenHash;
  try {
    hash = entry.engine.hash();
  } catch (error) {
    runtime.logger.error("reading a seat's screen hash threw", { seat, error });
    return;
  }
  if (hash === entry.lastHash) {
    return;
  }
  entry.lastHash = hash;
  try {
    runtime.events.hashChanged(seat, hash);
  } catch (error) {
    runtime.logger.error("publishing a seat's screen hash threw", { seat, error });
  }
  wake(runtime, entry, hash);
}

/**
 * Once per turn: bump the revision of every written seat and notify its watchers, then hash
 * every damaged seat and publish the hashes that moved. The revision runs first
 * (`events/SeatAttach.kt:604-606`), so a watcher that paints memo-checked absorbs the turn
 * and the hash event that follows paints nothing new.
 */
function flush(runtime: ScreenRuntime): void {
  runtime.isFlushScheduled = false;
  const revised = [...runtime.revisionDirty];
  runtime.revisionDirty.clear();
  for (const seat of revised) {
    bumpRevision(runtime, seat);
  }
  const flushing = [...runtime.dirty];
  runtime.dirty.clear();
  for (const seat of flushing) {
    publishHash(runtime, seat);
  }
}

function scheduleFlush(runtime: ScreenRuntime): void {
  if (runtime.isFlushScheduled) {
    return;
  }
  runtime.isFlushScheduled = true;
  runtime.clock.defer(() => {
    flush(runtime);
  });
}

/** The sync-deadline timer fired: a flush is handled exactly as a feed is, then the next deadline is armed. */
function fireSyncDeadline(runtime: ScreenRuntime, entry: ScreenEntry): void {
  entry.syncTimer = undefined;
  try {
    const outcome = entry.engine.tick();
    if (outcome.isFlushed) {
      const held = entry.engine.takeReplies();
      if (held.length > 0) {
        runtime.replies.send(entry.seat, held);
      }
      // The buffered update is now visible: its revision moves even when the text hash does
      // not, since the flush may have moved only the cursor or the modes.
      markRevisionDirty(runtime, entry.seat);
      if (outcome.isDamaged) {
        markDirty(runtime, entry.seat);
      }
    }
    armSyncDeadline(runtime, entry);
  } catch (error) {
    runtime.logger.error("screen sync deadline flush threw", { seat: entry.seat, error });
  }
}

export function createScreenRuntime(ports: ScreenRuntimePorts): ScreenRuntime {
  return {
    ...ports,
    screens: new Map(),
    frozen: new Map(),
    dirty: new Set(),
    revisionDirty: new Set(),
    isFlushScheduled: false,
  };
}

/** Puts a new blank screen for the seat among the open ones. */
export function addScreen(
  runtime: ScreenRuntime,
  screen: { readonly seat: SeatName; readonly size: GridSize },
): ScreenEntry {
  const entry: ScreenEntry = {
    seat: screen.seat,
    openedAt: runtime.clock.now(),
    lastOutputAt: undefined,
    engine: runtime.engines.create(screen.size),
    size: screen.size,
    lastHash: undefined,
    revision: 0,
    syncTimer: undefined,
    waiters: new Set(),
    revisionListeners: new Set(),
    isTruncated: false,
  };
  runtime.screens.set(screen.seat, entry);
  return entry;
}

export function markDirty(runtime: ScreenRuntime, seat: SeatName): void {
  runtime.dirty.add(seat);
  scheduleFlush(runtime);
}

/**
 * A write reached the screen, so its revision moves this turn whether or not the text hash
 * does: the engine reports damage from the text frame, and a cursor-only move, a recolor or
 * a mode flip leaves that frame alone. Coalesced per turn like the hash lane.
 */
export function markRevisionDirty(runtime: ScreenRuntime, seat: SeatName): void {
  runtime.revisionDirty.add(seat);
  scheduleFlush(runtime);
}

/**
 * The engine holds a synchronized update (DECSET 2026) and checks its deadline only when it is
 * next fed, so a seat that opens one and then goes quiet would show a stale frame until its next
 * chunk. After a feed that leaves one held, one timer per seat is armed for the deadline the
 * engine reports; an already-armed timer is left alone, so a chatty seat arms nothing per chunk.
 *
 * When it fires, a flush is handled exactly as a feed is: the revision moves, damage marks the
 * seat dirty, and the replies the engine held through the update go to the seat's process. The
 * turn's flush then publishes the hash only if it moved. A tick that flushed nothing, because a
 * later chunk ended the update before its deadline, moves nothing, so no viewport repaints for it.
 */
export function armSyncDeadline(runtime: ScreenRuntime, entry: ScreenEntry): void {
  if (entry.syncTimer !== undefined) {
    return;
  }
  const dueInMs = entry.engine.syncDeadlineMs();
  if (dueInMs === undefined) {
    return;
  }
  entry.syncTimer = runtime.clock.setTimer(dueInMs, () => {
    fireSyncDeadline(runtime, entry);
  });
}

/** Closes and disposes a seat's screen: its watchers dropped, its timers cleared, its waiters failed, and the text `freezeScreen` kept of it gone. */
export function closeScreen(runtime: ScreenRuntime, seat: SeatName): void {
  runtime.frozen.delete(seat);
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return;
  }
  runtime.screens.delete(seat);
  runtime.dirty.delete(seat);
  runtime.revisionDirty.delete(seat);
  entry.revisionListeners.clear();
  if (entry.syncTimer !== undefined) {
    runtime.clock.clearTimer(entry.syncTimer);
    entry.syncTimer = undefined;
  }
  for (const waiter of [...entry.waiters]) {
    releaseWaiter(runtime, entry, waiter, err({ kind: "noScreen", seat }));
  }
  try {
    entry.engine[Symbol.dispose]();
  } catch (error) {
    runtime.logger.warn("disposing a closed screen engine threw", { seat, error });
  }
}

/** Resolves when the frame's hash differs from `sinceHash`, or fails at the deadline. */
export function waitForScreenChange(
  runtime: ScreenRuntime,
  seat: SeatName,
  options: WaitOptions,
): Promise<Result<ScreenHash, WaitFailure>> {
  const entry = runtime.screens.get(seat);
  if (entry === undefined) {
    return Promise.resolve(err<WaitFailure>({ kind: "noScreen", seat }));
  }
  const hash = entry.engine.hash();
  if (options.sinceHash === undefined || options.sinceHash !== hash) {
    return Promise.resolve(ok(hash));
  }
  return new Promise<Result<ScreenHash, WaitFailure>>((resolve) => {
    const waiter: Waiter = { sinceHash: options.sinceHash, timer: undefined, settle: resolve };
    waiter.timer = runtime.clock.setTimer(options.timeoutMs, () => {
      entry.waiters.delete(waiter);
      let currentHash = entry.lastHash ?? hash;
      try {
        currentHash = entry.engine.hash();
      } catch (error) {
        runtime.logger.warn("reading a seat's screen hash at wait timeout threw", { seat, error });
      }
      waiter.settle(err({ kind: "timedOut", hash: currentHash }));
    });
    entry.waiters.add(waiter);
  });
}

/** One caller of `waitForChange`, parked until the hash moves, the deadline passes or the screen closes. */
export interface Waiter {
  readonly sinceHash: ScreenHash | undefined;
  timer: TimerId | undefined;
  settle(result: Result<ScreenHash, WaitFailure>): void;
}

/** One seat's open screen and what the service tracks about it between turns. */
export interface ScreenEntry {
  readonly seat: SeatName;
  openedAt: number;
  lastOutputAt: number | undefined;
  /** Replaced only when the screen is rebuilt from a replay. */
  engine: ScreenEngine;
  size: GridSize;
  /** The last hash published, so an unchanged frame publishes nothing (`events/SeatAttach.kt:620-629`). */
  lastHash: ScreenHash | undefined;
  /** Bumped once per turn the screen was written, whatever the hash did. */
  revision: number;
  /** Armed while the engine holds a synchronized update whose deadline has not passed. */
  syncTimer: TimerId | undefined;
  readonly waiters: Set<Waiter>;
  readonly revisionListeners: Set<(revision: number) => void>;
  /**
   * Output the terminal produced never reached this screen, or the replay that built it was cut. It reads as
   * truncated and draws no checkpoint until a whole replay rebuilds it, since a checkpoint would claim a
   * fidelity the screen no longer has.
   */
  isTruncated: boolean;
}

/** What the screen service works from: its ports, every open screen, and the seats written this turn. */
export interface ScreenRuntime {
  readonly engines: ScreenEngineFactory;
  readonly events: ScreenEvents;
  /** Where a deadline flush's query answers go, since no `feed` call is there to return them. */
  readonly replies: SeatReplies;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly screens: Map<SeatName, ScreenEntry>;
  /** What a seat's process printed, kept past its exit in place of its screen (`freezeScreen`), until it is closed. */
  readonly frozen: Map<SeatName, ScreenCapture>;
  /** Seats whose text hash may have moved this turn. */
  readonly dirty: Set<SeatName>;
  /** Seats written this turn, whatever the hash did. */
  readonly revisionDirty: Set<SeatName>;
  isFlushScheduled: boolean;
}

/** The ports a runtime is made from. */
export type ScreenRuntimePorts = Pick<ScreenRuntime, "engines" | "events" | "replies" | "clock" | "logger">;
