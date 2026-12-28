import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { CLOSED_AS_IDLE } from "#kernel/verb-handler.ts";
import type { SeatExit, SeatSignal } from "./seat.types.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import {
  isLeaderRunning,
  type LeaderObservationDeps,
  type LeaderWatch,
  type PipeLeader,
  signalLeader,
  stopLeader,
  watchAgain,
  watchOf,
} from "./seat-pipe-leader.service.ts";
import { PIPE_REPLACE_WINDOW_MS } from "./seat-pipe-line.service.ts";
import type { ScopeStopOutcome, SparedProcesses } from "./seat-scopes.port.ts";

/*
 * A pipe seat's process (docs/architecture.md): its caller started it and keeps its standard streams, so the daemon
 * holds only its pid, bound to the process's start. Its exit is what the caller reports, or, when no report comes,
 * that process's end, looked for on a timer. A program that moves to another scope runs on as the seat's. A leader
 * found gone ends the seat only once its launcher is gone too, or has had its time to report how it ended. A look
 * once the leader was found asks the host nothing while the seat's launcher is there, asking for its input: that
 * launcher reports its program's exit and then closes its connection, which ends its presence at once, so a leader gone
 * unreported is looked for again at the next look after the launcher's connection is lost or it stops asking. A
 * write is refused, since its input is its caller's; a signal goes to the process the pid named, never to a later one.
 */

const VANISHED: SeatExit = { code: undefined, signal: undefined };
/** How long a launcher that may still be there has to report an exit. One held up on a loaded machine took 19 s. */
const PIPE_EXIT_REPORT_GRACE_MS = 30_000;

interface PipeProcessDeps extends LeaderObservationDeps {
  readonly clock: Clock;
  readonly livenessPollMs: number;
  /** Whether the seat's launcher is there for the seat's process, asking for its input (`PipeInputs`). */
  isLauncherPresent(seat: SeatName): boolean;
  /** The connection the seat's launcher last reported its leader on; undefined for a report made off the wire. */
  reportConnectionOf(seat: SeatName): AbortSignal | undefined;
  /** Whether the daemon is stopping, which waits for the seats it ends. */
  isDraining(): boolean;
}

/** A started pipe process, and the latch that ends it with the exit its caller reports. */
interface RunningPipe {
  readonly process: SeatProcess;
  finish(exit: SeatExit): void;
  beginReplace(onExpired?: () => void): void;
  cancelReplace(): void;
  replace(leader: PipeLeader): void;
}

interface ExitLatch {
  readonly exited: Promise<SeatExit>;
  isDone(): boolean;
  finish(exit: SeatExit): void;
}

function exitLatch(onFinish: () => void): ExitLatch {
  let settle: (exit: SeatExit) => void = () => undefined;
  const exited = new Promise<SeatExit>((resolve) => {
    settle = resolve;
  });
  let isDone = false;
  return {
    exited,
    isDone: () => isDone,
    finish: (exit: SeatExit): void => {
      if (isDone) {
        return;
      }
      isDone = true;
      onFinish();
      settle(exit);
    },
  };
}

/**
 * How long after its leader is found gone the seat's launcher may still report the exit. The host closes a dead
 * launcher's connection, so a launcher whose connection was lost counts as gone. One whose connection is open, or was
 * closed as idle by this daemon, may only be held up; while the daemon is stopping, that buys it one look more.
 */
function reportGraceMs(deps: PipeProcessDeps, seat: SeatName): number {
  const connection = deps.reportConnectionOf(seat);
  if (connection === undefined || (connection.aborted && connection.reason !== CLOSED_AS_IDLE)) {
    return 0;
  }
  if (deps.isDraining()) {
    return deps.livenessPollMs;
  }
  return PIPE_EXIT_REPORT_GRACE_MS;
}

/** Looks for the leader on a timer until the latch settles, and settles it when the leader is gone. */
function watchLeader(
  deps: PipeProcessDeps,
  watch: LeaderWatch,
  options: { readonly latch: ExitLatch; isActive(): boolean },
): { stop(): void; checkNow(): void } {
  const { clock, logger } = deps;
  const { latch } = options;
  const { leader } = watch;
  let timer: TimerId | undefined;
  let goneSince: number | undefined;
  const clearTimer = (): void => {
    if (timer !== undefined) {
      clock.clearTimer(timer);
      timer = undefined;
    }
  };
  const lookAgain = (): void => {
    if (options.isActive() && !latch.isDone() && timer === undefined) {
      timer = clock.setTimer(deps.livenessPollMs, look);
    }
  };
  const answered = (isThere: boolean): void => {
    if (isThere) {
      goneSince = undefined;
      lookAgain();
      return;
    }
    goneSince ??= clock.monotonicMs();
    if (clock.monotonicMs() - goneSince < reportGraceMs(deps, leader.seat)) {
      lookAgain();
      return;
    }
    logger.info("a pipe seat's leader ended with no exit reported", { seat: leader.seat, pid: leader.pid });
    latch.finish(VANISHED);
  };
  function look(): void {
    clearTimer();
    if (!options.isActive() || latch.isDone()) {
      return;
    }
    if (watch.isFound && deps.isLauncherPresent(leader.seat)) {
      lookAgain();
      return;
    }
    void isLeaderRunning(deps, watch).then(
      (isThere) => {
        if (options.isActive()) {
          answered(isThere);
        }
      },
      (lookError: unknown) => {
        logger.warn("a pipe seat's leader could not be looked for", {
          seat: leader.seat,
          error: String(lookError),
        });
        lookAgain();
      },
    );
  }
  lookAgain();
  return { stop: clearTimer, checkNow: look };
}

function pipeInputRefusal(seat: SeatName): string {
  return `seat ${seat} is a pipe seat: its input and output belong to the program that started it, so nothing can be typed into it`;
}

interface PipeSlot {
  watch: LeaderWatch;
  stopWatching(): void;
  checkNow(): void;
  replaceTimer: TimerId | undefined;
  currentPid: number;
}

function clearReplaceTimer(clock: Clock, slot: PipeSlot): void {
  if (slot.replaceTimer !== undefined) {
    clock.clearTimer(slot.replaceTimer);
    slot.replaceTimer = undefined;
  }
}

function watchSlot(deps: PipeProcessDeps, slot: PipeSlot, latch: ExitLatch, next: LeaderWatch): void {
  slot.watch = next;
  const control = watchLeader(deps, next, { latch, isActive: (): boolean => slot.watch === next });
  slot.stopWatching = control.stop;
  slot.checkNow = control.checkNow;
}

function pauseForReplace(
  deps: PipeProcessDeps,
  slot: PipeSlot,
  latch: ExitLatch,
  onExpired: (() => void) | undefined,
): void {
  slot.stopWatching();
  slot.checkNow = (): void => undefined;
  clearReplaceTimer(deps.clock, slot);
  const paused = watchAgain(slot.watch);
  slot.watch = paused;
  // Past the longest a replacement takes, the old leader is watched again and what waited for its end goes on.
  slot.replaceTimer = deps.clock.setTimer(PIPE_REPLACE_WINDOW_MS, () => {
    slot.replaceTimer = undefined;
    if (!latch.isDone() && slot.watch === paused) {
      watchSlot(deps, slot, latch, watchAgain(paused));
      onExpired?.();
    }
  });
}

function cancelReplace(deps: PipeProcessDeps, slot: PipeSlot, latch: ExitLatch): void {
  if (slot.replaceTimer === undefined) {
    return;
  }
  clearReplaceTimer(deps.clock, slot);
  if (!latch.isDone()) {
    watchSlot(deps, slot, latch, watchAgain(slot.watch));
  }
}

async function stopPipeLeader(
  deps: PipeProcessDeps,
  slot: PipeSlot,
  options: { readonly latch: ExitLatch; readonly seat: SeatName; readonly spared: SparedProcesses },
): Promise<ScopeStopOutcome> {
  const outcome = await stopLeader(deps, slot.watch, options.spared);
  if (slot.replaceTimer === undefined && outcome !== "failed" && reportGraceMs(deps, options.seat) === 0) {
    options.latch.finish(VANISHED);
  }
  return outcome;
}

/** Starts holding the leader as a seat process. `onDisposed` hears the machine let it go. */
function startPipeProcess(
  deps: PipeProcessDeps,
  leader: PipeLeader,
  options: { onDisposed(): void },
): RunningPipe {
  const slot: PipeSlot = {
    watch: watchOf(deps, leader),
    stopWatching: () => undefined,
    checkNow: () => undefined,
    replaceTimer: undefined,
    currentPid: leader.pid,
  };
  const stopAll = (): void => {
    slot.stopWatching();
    slot.checkNow = (): void => undefined;
    clearReplaceTimer(deps.clock, slot);
  };
  const latch = exitLatch(stopAll);
  watchSlot(deps, slot, latch, slot.watch);
  return {
    finish: latch.finish,
    beginReplace: (onExpired?: () => void): void => pauseForReplace(deps, slot, latch, onExpired),
    cancelReplace: (): void => cancelReplace(deps, slot, latch),
    replace: (nextLeader: PipeLeader): void => {
      stopAll();
      slot.currentPid = nextLeader.pid;
      watchSlot(deps, slot, latch, watchOf(deps, nextLeader));
    },
    process: {
      get pid(): number {
        return slot.currentPid;
      },
      write: (): never => {
        throw new Error(pipeInputRefusal(leader.seat));
      },
      resize: (): void => undefined,
      signal: (signal: SeatSignal): void => signalLeader(deps, slot.watch, signal),
      stopTree: (spared: SparedProcesses): Promise<ScopeStopOutcome> =>
        stopPipeLeader(deps, slot, { latch, seat: leader.seat, spared }),
      checkExited: (): void => {
        if (slot.replaceTimer === undefined) {
          slot.checkNow();
        }
      },
      isBeingReplaced: (): boolean => slot.replaceTimer !== undefined,
      onData: (): void => undefined,
      exited: latch.exited,
      [Symbol.dispose]: (): void => {
        stopAll();
        options.onDisposed();
      },
    },
  };
}

export type { PipeProcessDeps, RunningPipe };
export { PIPE_EXIT_REPORT_GRACE_MS, pipeInputRefusal, startPipeProcess };
