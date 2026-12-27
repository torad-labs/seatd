import type { TimerId } from "#kernel/clock.port.ts";
import { HOLDER_ENDED_CAUSE, PIPE_LEFT_RUNNING_CAUSE, type SeatRecord } from "./seat.types.ts";
import type { SeatCore, SeatGeneration, SeatRuntime } from "./seat-core.service.ts";
import { drainSeats, hasUnstampedEnd, waitForSettled } from "./seat-drain.service.ts";
import type { SeatHolding } from "./seat-holding.port.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import { retryPendingStamps, stamp } from "./seat-stamps.service.ts";
import { isEndPending } from "./seat-state-view.policy.ts";
import type { TerminalReplay } from "./terminal-holder.port.ts";

/*
 * The seats' side of the terminal holder while this daemon runs (docs/architecture.md sections 5,
 * 6.3 and 6.4): the checkpoints that keep each replay short, what the seats do when the holder stops
 * or loses them, and the planned stop that hands every seat on to the next daemon, or ends them when the
 * holder stops with it.
 */

/** The checkpoint timer, armed once the holder is reached and stopped at the handover. */
interface CheckpointClock {
  timer: TimerId | undefined;
}

function generationOf(core: SeatCore, process: SeatProcess): SeatGeneration | undefined {
  for (const [seat, runtime] of core.runtimes) {
    if (runtime.process === process) {
      return { core, seat, runtime };
    }
  }
  return undefined;
}

/** The seat that drives `process` now, and its record, or undefined when no seat does. */
function heldSeatOf(
  core: SeatCore,
  process: SeatProcess,
): { readonly generation: SeatGeneration; readonly record: SeatRecord } | undefined {
  const generation = generationOf(core, process);
  if (generation === undefined) {
    return undefined;
  }
  const record = core.deps.registry.get(generation.seat);
  if (record === undefined) {
    return undefined;
  }
  return { generation, record };
}

/** A seat whose screen this daemon draws: live, its screen open and fed. */
function isDrawn(record: SeatRecord, runtime: SeatRuntime): boolean {
  return record.state.kind === "live" && runtime.isScreenOpen && runtime.isFeeding;
}

/** Sends the seat's screen when it changed since the last one sent, or always when `isForced`. */
function checkpointSeat(core: SeatCore, holding: SeatHolding, record: SeatRecord, isForced: boolean): void {
  const runtime = core.runtimes.get(record.seat);
  if (runtime?.process === undefined || !isDrawn(record, runtime)) {
    return;
  }
  const drawing = core.deps.screens.checkpoint(record.seat);
  if (drawing === undefined) {
    return;
  }
  if (!isForced && drawing.revision === runtime.checkpointedRevision) {
    return;
  }
  holding.checkpoint(runtime.process, drawing);
  runtime.checkpointedRevision = drawing.revision;
}

function checkpointSeats(core: SeatCore, holding: SeatHolding, isForced: boolean): void {
  for (const record of core.deps.registry.live()) {
    try {
      checkpointSeat(core, holding, record, isForced);
    } catch (error) {
      core.deps.logger.warn("a seat's checkpoint could not be drawn", { seat: record.seat, error });
    }
  }
}

function armCheckpoints(core: SeatCore, holding: SeatHolding, clock: CheckpointClock): void {
  clock.timer = core.deps.clock.setTimer(core.deps.limits.checkpointIntervalMs, () => {
    clock.timer = undefined;
    if (core.isHandingOver) {
      return;
    }
    checkpointSeats(core, holding, false);
    armCheckpoints(core, holding, clock);
  });
}

/**
 * The holder interrupts live seats; a leader already completed keeps its pending natural end. A pipe seat's process
 * is its caller's, not the holder's, so the holder's stop does not end it (docs/architecture.md).
 */
function stampHolderStopping(core: SeatCore): void {
  for (const record of core.deps.registry.live()) {
    const isPipe = core.runtimes.get(record.seat)?.external !== undefined;
    if (!isPipe && hasUnstampedEnd(record.state.kind) && !isEndPending(record.state)) {
      stamp(core, record, { reason: "daemonShutdown", cause: undefined });
    }
  }
}

/** The holder lost the process: its episode ends with the holder before its exit, which has no code or signal, comes. */
function stampHolderEnded(core: SeatCore, process: SeatProcess): void {
  const held = heldSeatOf(core, process);
  if (held !== undefined && hasUnstampedEnd(held.record.state.kind)) {
    stamp(core, held.record, { reason: "faultTruncated", cause: HOLDER_ENDED_CAUSE });
  }
}

/** The holder kept the process through a reconnect, but this daemon missed what it read meanwhile. */
function rebuildScreen(core: SeatCore, process: SeatProcess, replay: TerminalReplay): void {
  const held = heldSeatOf(core, process);
  if (held === undefined || !isDrawn(held.record, held.generation.runtime)) {
    return;
  }
  const { seat } = held.generation;
  try {
    core.deps.screens.restore(seat, replay);
  } catch (error) {
    core.deps.logger.error("rebuilding a seat's screen replay failed; resetting screen", {
      seat,
      error: String(error),
    });
    try {
      core.deps.screens.reset(seat);
    } catch (resetError) {
      held.generation.runtime.isFeeding = false;
      core.deps.logger.error("resetting a seat's screen after replay failure threw; stopping screen feed", {
        seat,
        error: String(resetError),
      });
    }
  }
  held.generation.runtime.checkpointedRevision = undefined;
}

/**
 * A pipe seat's episode ends at the handover: its process is its caller's, which no holder hands to the next daemon,
 * so that daemon opens a new episode when the caller registers it again. A crash leaves the episode to recovery.
 */
function stampPipeSeatsLeft(core: SeatCore): void {
  for (const record of core.deps.registry.live()) {
    const isPipe = core.runtimes.get(record.seat)?.external !== undefined;
    if (isPipe && hasUnstampedEnd(record.state.kind) && !isEndPending(record.state)) {
      stamp(core, record, { reason: "faultTruncated", cause: PIPE_LEFT_RUNNING_CAUSE });
    }
  }
}

/** Every spawn not yet answered, which a handover waits for so each new seat goes with the rest. */
function spawnsInFlight(core: SeatCore): readonly Promise<unknown>[] {
  return [...core.spawnsInFlight.values()].flatMap((pending) => [...pending].map(({ answered }) => answered));
}

/** Settles when every spawn in flight has answered, or the deadline passes. */
function awaitAllSpawns(core: SeatCore, deadlineMs: number): Promise<void> {
  const { clock } = core.deps;
  return new Promise((resolve) => {
    const timer = clock.setTimer(deadlineMs, resolve);
    void Promise.allSettled(spawnsInFlight(core)).then(
      () => {
        clock.clearTimer(timer);
        resolve();
      },
      (error: unknown) => {
        core.deps.logger.warn("waiting for spawns in flight failed during handover", { error });
        clock.clearTimer(timer);
        resolve();
      },
    );
  });
}

/** A seat the next daemon takes over runs on, and one ending finishes first; only the rest are unsettled. */
function isHandedOver(record: SeatRecord): boolean {
  const { kind } = record.state;
  return kind === "live" || kind === "settled" || kind === "stuck";
}

/** What the seats keep of the holder between its stop and the holder that answers after it. */
interface HolderStops {
  /** When this daemon heard the holder say it was stopping, until a holder answers again. */
  stoppedAt: number | undefined;
  readonly listeners: HolderReturnListener[];
}

/**
 * A holder answered after the connection dropped. A new one after the old one said it was stopping means
 * the holder was stopped gracefully and started again, so the listeners hear when it stopped. After a crash
 * the old holder said nothing, and a reconnect to the same holder ended no seat: neither is heard.
 */
function holderAnswered(core: SeatCore, stops: HolderStops, holder: { readonly isNew: boolean }): void {
  const since = stops.stoppedAt;
  stops.stoppedAt = undefined;
  if (!holder.isNew || since === undefined) {
    return;
  }
  for (const listener of stops.listeners) {
    try {
      listener({ since });
    } catch (error) {
      core.deps.logger.warn("a listener to the holder's return threw", { error });
    }
  }
}

/**
 * A stuck seat's background heal is this daemon's alone: the holder keeps terminals, not wedged scopes, and once
 * the daemon drains, no heal runs (`scheduleStuckHeal`). So its timer is cancelled rather than left armed on the clock
 * after the seats are handed over, as a drain cancels it.
 */
function cancelStuckHeals(core: SeatCore): void {
  for (const record of core.deps.registry.live()) {
    const runtime = core.runtimes.get(record.seat);
    if (record.state.kind === "stuck" && runtime?.stopTimer !== undefined) {
      core.deps.clock.clearTimer(runtime.stopTimer);
      runtime.stopTimer = undefined;
    }
  }
}

/** Sends the planned goodbye, waiting for queued checkpoints and the `detach` frame to drain first. */
async function detachDrained(holding: SeatHolding, deadlineMs: number): Promise<void> {
  if (holding.detachAndDrain !== undefined) {
    await holding.detachAndDrain(deadlineMs);
    return;
  }
  holding.detach();
}

/**
 * The planned stop with a holder: refuses new spawns, lets the ones in flight answer and the seats
 * already ending finish, sends every live seat's checkpoint, and detaches, so the holder keeps every
 * terminal for the next daemon. It kills no seat, and stamps only the episodes of pipe seats, whose processes no
 * holder keeps (`stampPipeSeatsLeft`). `unsettled` counts the seats
 * still ending at the deadline and the stamps still unwritten, so the daemon withholds the graceful
 * marker while either remains, as a drain does.
 */
async function handOverSeats(
  core: SeatCore,
  holding: SeatHolding,
  options: { readonly deadlineMs: number },
): Promise<{ readonly unsettled: number }> {
  const startedAt = core.deps.clock.monotonicMs();
  core.isDraining = true;
  core.isHandingOver = true;
  core.quiesced.abort();
  cancelStuckHeals(core);
  await awaitAllSpawns(core, options.deadlineMs);
  const leftMs = Math.max(0, options.deadlineMs - (core.deps.clock.monotonicMs() - startedAt));
  await waitForSettled(core, { deadlineMs: leftMs, isQuiet: isHandedOver });
  checkpointSeats(core, holding, true);
  stampPipeSeatsLeft(core);
  retryPendingStamps(core);
  const detachLeftMs = Math.max(0, options.deadlineMs - (core.deps.clock.monotonicMs() - startedAt));
  await detachDrained(holding, detachLeftMs);
  const ending = core.deps.registry.live().filter((record) => !isHandedOver(record));
  const counted = new Set(ending.map((record) => record.episode));
  const unwritten = [...core.pendingStamps.keys()].filter((episode) => !counted.has(episode));
  core.deps.logger.info("handed the seats to the terminal holder", {
    seats: core.deps.registry.live().filter((record) => record.state.kind === "live").length,
  });
  return { unsettled: ending.length + unwritten.length };
}

/**
 * The drain at the user manager's stop, which stops the holder and every seat's scope beside this daemon:
 * the seats end here, stamped for the stop as with no holder, so none is left to end unrecorded with the
 * holder, and then the daemon says its goodbye (docs/architecture.md section 6.3).
 */
async function endHeldSeats(
  core: SeatCore,
  holding: SeatHolding,
  options: { readonly deadlineMs: number },
): Promise<{ readonly unsettled: number }> {
  const startedAt = core.deps.clock.monotonicMs();
  const drained = await drainSeats(core, options);
  const detachLeftMs = Math.max(0, options.deadlineMs - (core.deps.clock.monotonicMs() - startedAt));
  await detachDrained(holding, detachLeftMs);
  return drained;
}

/** Hears that a holder which stopped, and stopped every seat with it, was replaced: `since` is when it stopped. */
export type HolderReturnListener = (stop: { readonly since: number }) => void;

/** The seats' hold on the holder once it listens: the checkpoints, and who hears a stopped holder replaced. */
export interface HoldingListening {
  startCheckpoints(): void;
  onHolderReturned(listener: HolderReturnListener): void;
}

/** Hears the holder for the seats, and keeps their replays short once it is reached. */
export function listenToHolding(core: SeatCore, holding: SeatHolding): HoldingListening {
  const clock: CheckpointClock = { timer: undefined };
  const stops: HolderStops = { stoppedAt: undefined, listeners: [] };
  holding.listen({
    stopping: (): void => {
      stops.stoppedAt ??= core.deps.clock.now();
      stampHolderStopping(core);
    },
    ending: (process: SeatProcess): void => stampHolderEnded(core, process),
    rebuilt: (process: SeatProcess, replay: TerminalReplay): void => rebuildScreen(core, process, replay),
    answered: (holder: { readonly isNew: boolean }): void => holderAnswered(core, stops, holder),
  });
  return {
    startCheckpoints: (): void => {
      if (clock.timer === undefined) {
        armCheckpoints(core, holding, clock);
      }
    },
    onHolderReturned: (listener: HolderReturnListener): void => {
      stops.listeners.push(listener);
    },
  };
}

/** The planned stop with a holder: the seats go on to the next daemon, or end when `shouldEndSeats` says the holder stops too. */
export function stopHeldSeats(
  core: SeatCore,
  holding: SeatHolding,
  options: { readonly deadlineMs: number; readonly shouldEndSeats?: boolean },
): Promise<{ readonly unsettled: number }> {
  if (options.shouldEndSeats === true) {
    return endHeldSeats(core, holding, options);
  }
  return handOverSeats(core, holding, options);
}
