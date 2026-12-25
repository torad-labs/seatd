import type { Membership } from "@seatd/host/containment-membership.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { isCurrent, type SeatCore, type SeatGeneration } from "./seat-core.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import {
  isLeaderLifeEnded,
  killLeaderLife,
  leaderLifeOf,
  placeOfLeader,
} from "./seat-leader-life.service.ts";
import { liveLeaderOf } from "./seat-scope-stop.policy.ts";
import type { ScopeStopOutcome, SparedProcesses } from "./seat-scopes.port.ts";
import { EXIT_REPORT_WAIT_MS } from "./seat-unreported-kill.service.ts";

/*
 * The seat's leader in a stop of its seat (`seat-scope-stop.service.ts`): whether the stop of the seat's scope left it
 * running, and how it is then ended, through its own handle or by its recorded life.
 */

/** What a stop of a seat's scope answered; for a seat with none, `gone`, as nothing but its leader is there to stop. */
interface AnsweredStop {
  readonly scope: ScopeName | undefined;
  readonly outcome: ScopeStopOutcome;
}

/**
 * The seat's leader while it may still run: undefined once its exit has been dispatched, or once this generation is no
 * longer the seat's, either of which proves it ended.
 */
function runningLeaderOf(generation: SeatGeneration): number | undefined {
  if (!isCurrent(generation)) {
    return undefined;
  }
  return liveLeaderOf(generation.core.deps.registry.get(generation.seat)?.state);
}

/**
 * The leader a stop of the seat's scope is given: the running one, unless its recorded life has ended, heard or not, as
 * the host may have given its pid to another process by now.
 */
function leaderToStop(generation: SeatGeneration): number | undefined {
  const leader = runningLeaderOf(generation);
  if (leader !== undefined && isLeaderLifeEnded(generation, leader)) {
    return undefined;
  }
  return leader;
}

/**
 * Where the seat's leader is, when a stop of its scope answered and left it running, or may have: undefined when that
 * answer settles the leader too. systemd having no unit says only that none was there when it looked: `systemd-run`
 * asks for the scope after it starts, and makes it even after such a stop, and a program that moved to another scope
 * runs on there. So `gone` settles a leader only once its life has ended. `stopped` ended all that was in the scope, so
 * it settles any leader but one known to be outside. `failed` settles nothing, and the whole stop is tried again.
 */
function leaderLeftBy(generation: SeatGeneration, stop: AnsweredStop): Membership | undefined {
  const pid = runningLeaderOf(generation);
  if (stop.outcome === "failed" || pid === undefined) {
    return undefined;
  }
  const placed = placeOfLeader(generation, { scope: stop.scope, pid });
  if (placed === "ended" || (stop.outcome === "stopped" && placed !== "outside")) {
    return undefined;
  }
  return placed;
}

/**
 * The leaders of this daemon's seats but `seat`, by their lives, or by their pids where those were never read. A stop of
 * a program spares each one it started, as a pipe seat's, since that one runs in a scope of its own, which a stop of the
 * program's scope leaves alone too.
 */
function leadersBeside(core: SeatCore, seat?: SeatName): SparedProcesses {
  return () =>
    core.deps.registry.live().flatMap((record) => {
      const pid = liveLeaderOf(record.state);
      if (record.seat === seat || pid === undefined) {
        return [];
      }
      return [leaderLifeOf(core.runtimes.get(record.seat), pid) ?? { pid }];
    });
}

/**
 * Whether the leader is proven ended within `EXIT_REPORT_WAIT_MS`: its handle reports its exit; the seat's state no
 * longer has it running, as when another path read its end first; or its handle can no longer report it, the holder
 * having stopped answering, and its recorded life has ended. Each of those is an event this waits on, the holder's each
 * failed reconnect among them, at which the life is read again; nothing is polled. Once the wait is over, as when a
 * connected holder says nothing, the life alone decides.
 */
function leaderEnded(generation: SeatGeneration, process: SeatProcess): Promise<boolean> {
  const isGone = (): boolean => {
    const leader = runningLeaderOf(generation);
    return leader === undefined || isLeaderLifeEnded(generation, leader);
  };
  const isProven = (): boolean =>
    runningLeaderOf(generation) === undefined || (process.isReportable?.() === false && isGone());
  if (isProven()) {
    return Promise.resolve(true);
  }
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const { settleWaiters, deps } = generation.core;
  const check = (): void => {
    if (isProven()) {
      finish(true);
    }
  };
  const stopHearing = process.onUnreportable?.(check);
  const timer = deps.clock.setTimer(EXIT_REPORT_WAIT_MS, () => finish(isGone()));
  const finish = (isEnded: boolean): void => {
    deps.clock.clearTimer(timer);
    settleWaiters.delete(check);
    stopHearing?.();
    resolve(isEnded);
  };
  settleWaiters.add(check);
  const exited = (): void => finish(true);
  process.exited.then(exited, exited);
  return promise;
}

/**
 * Sends the process on a terminal SIGKILL through its own handle: true where that is confirmed. Where it is not, the
 * holder having stopped answering or said nothing in time, the kill goes to the leader's recorded life itself, and to
 * nothing else: true where the system took it.
 */
async function killedByHandle(generation: SeatGeneration, process: SeatProcess): Promise<boolean> {
  let isDelivered = false;
  if (process.stopExact === undefined) {
    process.signal("SIGKILL");
  } else {
    isDelivered = await process.stopExact(generation.core.deps.clock);
  }
  const leader = runningLeaderOf(generation);
  if (isDelivered === true || leader === undefined) {
    return isDelivered;
  }
  return killLeaderLife(generation, leader);
}

/**
 * The one kill of the leader through its own handle: a kill already asking it, by this stop, another, or a Stop by
 * episode, is the same kill, and its answer is this one's. Its exit is classified once the delivery is known.
 */
async function sharedHandleKill(generation: SeatGeneration, process: SeatProcess): Promise<boolean> {
  const { runtime } = generation;
  if (runtime.exactStop !== undefined) {
    return await runtime.exactStop;
  }
  const delivery = killedByHandle(generation, process);
  runtime.exactStop = delivery;
  try {
    return await delivery;
  } finally {
    if (runtime.exactStop === delivery) {
      runtime.exactStop = undefined;
    }
  }
}

/**
 * Ends the leader through its own handle. A process no terminal holds is stopped with what it started, which nothing
 * hangs up on when it dies, and that stop says whether they ended. One on a terminal is killed, and its end waited
 * for: `failed` where that is not proven in time, so the whole stop is tried again.
 */
async function endedByHandle(generation: SeatGeneration): Promise<ScopeStopOutcome> {
  const { process } = generation.runtime;
  if (process === undefined) {
    return "gone";
  }
  if (process.stopTree !== undefined) {
    return await process.stopTree(leadersBeside(generation.core, generation.seat));
  }
  const isDelivered = await sharedHandleKill(generation, process);
  if (!(await leaderEnded(generation, process))) {
    return "failed";
  }
  if (isDelivered) {
    return "stopped";
  }
  return "gone";
}

/** Kills a stuck seat's leader where it runs, waiting for no exit: the seat let its terminal go, which reports none. */
async function killStuckLeader(generation: SeatGeneration): Promise<void> {
  const { process } = generation.runtime;
  const pid = runningLeaderOf(generation);
  if (process?.stopTree !== undefined) {
    await process.stopTree(leadersBeside(generation.core, generation.seat));
  } else if (pid !== undefined) {
    killLeaderLife(generation, pid);
  }
}

export { endedByHandle, killedByHandle, killStuckLeader, leaderLeftBy, leadersBeside, leaderToStop };
