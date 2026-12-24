import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import {
  isLeaderLifeEnded,
  killLeaderLife,
  type LeaderPlace,
  placeOfLeader,
} from "./seat-leader-life.service.ts";
import { liveLeaderOf } from "./seat-scope-stop.policy.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";
import { endUnreportedKill } from "./seat-unreported-kill.service.ts";

/** How often a stuck seat retries stopping its wedged scope in the background once fast retries give up. */
const STUCK_SCOPE_HEAL_MS = 30_000;

/** A scope stop the machine asked for: which scope, and which attempt it is. */
interface ScopeStop {
  readonly scope: ScopeName;
  readonly attempt: number;
}

function scopeStopEvent(outcome: ScopeStopOutcome, stop: ScopeStop): SeatLifecycleEvent {
  if (outcome === "failed") {
    return {
      kind: "scopeStopFailed",
      reason: `the stop of ${stop.scope} failed, attempt ${stop.attempt}`,
    };
  }
  return { kind: "scopeStopped", outcome };
}

function invokeScopeStop(
  generation: SeatGeneration,
  scope: ScopeName,
  leader: number | undefined,
): Promise<ScopeStopOutcome> {
  try {
    return generation.core.deps.scopes.stop(scope, leader);
  } catch (error) {
    return Promise.reject(error);
  }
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
 * Settles once the leader is proven ended: its handle reports its exit; the seat's state no longer has it running, as
 * when another path read its end first; or its handle can no longer report it, the holder having stopped answering,
 * and its recorded life has ended. Each of those is an event this waits on, the holder's each failed reconnect
 * among them, at which the life is read again; nothing is polled.
 */
function leaderEnded(generation: SeatGeneration, process: SeatProcess): Promise<void> {
  const isProven = (): boolean => {
    const leader = runningLeaderOf(generation);
    return (
      leader === undefined || (process.isReportable?.() === false && isLeaderLifeEnded(generation, leader))
    );
  };
  if (isProven()) {
    return Promise.resolve();
  }
  const { promise, resolve } = Promise.withResolvers<void>();
  const { settleWaiters } = generation.core;
  const check = (): void => {
    if (isProven()) {
      finish();
    }
  };
  const stopHearing = process.onUnreportable?.(check);
  const finish = (): void => {
    settleWaiters.delete(check);
    stopHearing?.();
    resolve();
  };
  settleWaiters.add(check);
  process.exited.then(finish, finish);
  return promise;
}

/**
 * Ends the process through its own handle: true where that is confirmed. A process no terminal holds is ended with
 * everything it started, which nothing hangs up on when it dies; one on a terminal is sent SIGKILL. A handle whose
 * holder stopped answering delivers nothing, so the kill goes to the leader's recorded life itself, and to nothing else.
 */
async function killedByHandle(generation: SeatGeneration, process: SeatProcess): Promise<boolean> {
  if (process.stopTree !== undefined) {
    return await process.stopTree();
  }
  let isDelivered = false;
  if (process.stopExact === undefined) {
    process.signal("SIGKILL");
  } else {
    isDelivered = await process.stopExact(generation.core.deps.clock);
  }
  const leader = runningLeaderOf(generation);
  if (isDelivered === true || process.isReportable?.() !== false || leader === undefined) {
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
 * Ends the leader through its own handle and answers at its exit: by the scope's stop asked again, for whatever the
 * wrapper made meanwhile, whose "gone" counts as stopped where the handle confirmed the kill.
 */
async function endedThroughHandle(generation: SeatGeneration, scope: ScopeName): Promise<ScopeStopOutcome> {
  const { process } = generation.runtime;
  if (process === undefined) {
    return "gone";
  }
  const isDelivered = await sharedHandleKill(generation, process);
  await leaderEnded(generation, process);
  const after = await invokeScopeStop(generation, scope, undefined);
  if (after === "gone" && isDelivered) {
    return "stopped";
  }
  return after;
}

/**
 * What a "gone" from the scope's stop comes to while the seat's leader may still run. systemd having no unit says
 * only that none was there when it looked: `systemd-run` asks for the scope after it starts, and makes it even after
 * such a stop, and a program that moved to another scope runs on there. So the "gone" counts only once the leader is
 * proven dead, and each step follows the answer before it, the leader's life read after the stop answered. A leader
 * whose recorded life has ended leaves the "gone" as it is. Where a live leader is placed proves nothing of its death:
 * one the holder's end reparented reads outside its scope and may still enter it. A leader now inside its scope had it
 * made since, so the scope's stop is asked again. Any other, still entering, outside, or one the host cannot place, or
 * one a second stop still finds no unit for, is ended through its own handle, and the stop is answered at its end,
 * asked again, which also stops a scope it entered.
 */
async function answerOfGone(
  generation: SeatGeneration,
  scope: ScopeName,
  leader: { readonly pid: number; readonly placed: LeaderPlace },
): Promise<ScopeStopOutcome> {
  if (leader.placed === "ended") {
    return "gone";
  }
  if (leader.placed === "inside") {
    const again = await invokeScopeStop(generation, scope, leader.pid);
    if (again !== "gone") {
      return again;
    }
  }
  return await endedThroughHandle(generation, scope);
}

export function runScopeStop(
  generation: SeatGeneration,
  options: { readonly stop: ScopeStop; onEvent(event: SeatLifecycleEvent): void },
): Promise<ScopeStopOutcome> {
  const { stop } = options;
  const answer = (outcome: ScopeStopOutcome): ScopeStopOutcome => {
    options.onEvent(scopeStopEvent(outcome, stop));
    endUnreportedKill(generation, options.onEvent);
    return outcome;
  };
  const threw = (error: unknown): "failed" => {
    generation.core.deps.logger.warn("stopping a seat's scope threw", {
      seat: generation.seat,
      scope: stop.scope,
      attempt: stop.attempt,
      error: String(error),
    });
    options.onEvent({
      kind: "scopeStopFailed",
      reason: `the stop of ${stop.scope} threw, attempt ${stop.attempt}: ${String(error)}`,
    });
    return "failed";
  };
  // Every answer is given in the step the stop settles in, but two, given only once the leader is proven ended: a
  // "gone" while it may still run (`answerOfGone`), and a "stopped" that ended only what the leader left in the scope
  // it moved out of, which is ended through its own handle.
  const settle = async (outcome: ScopeStopOutcome): Promise<ScopeStopOutcome> => {
    const pid = runningLeaderOf(generation);
    if (outcome === "failed" || pid === undefined) {
      return answer(outcome);
    }
    const placed = placeOfLeader(generation, { scope: stop.scope, pid });
    if (outcome === "stopped" && placed !== "outside") {
      return answer(outcome);
    }
    try {
      return answer(await answerOfGone(generation, stop.scope, { pid, placed }));
    } catch (error) {
      return threw(error);
    }
  };
  return invokeScopeStop(generation, stop.scope, runningLeaderOf(generation)).then(settle, threw);
}

export function scheduleScopeStop(
  generation: SeatGeneration,
  options: {
    readonly scope: ScopeName;
    readonly attempt: number;
    readonly delayMs: number;
    onEvent(event: SeatLifecycleEvent): void;
  },
): void {
  const { clock } = generation.core.deps;
  const { runtime } = generation;
  if (runtime.stopTimer !== undefined) {
    clock.clearTimer(runtime.stopTimer);
  }
  runtime.stopTimer = clock.setTimer(options.delayMs, () => {
    runtime.stopTimer = undefined;
    if (isCurrent(generation)) {
      runtime.pendingStop = runScopeStop(generation, {
        stop: { scope: options.scope, attempt: options.attempt },
        onEvent: (event: SeatLifecycleEvent): void => options.onEvent(event),
      });
    }
  });
}

/**
 * Arms the stuck seat's background heal: a stop of its wedged scope every `STUCK_SCOPE_HEAL_MS` until one ends it.
 * A stop that fails, or that throws as a dropped bus call does, arms the next try while the seat is still stuck and
 * the daemon is not stopping; only a stop that ended the scope, or a seat no longer stuck, ends the heal.
 */
export function scheduleStuckHeal(
  generation: SeatGeneration,
  options: { readonly scope: ScopeName; onEvent(event: SeatLifecycleEvent): void },
): void {
  const { core, runtime, seat } = generation;
  if (core.isDraining) {
    return;
  }
  if (runtime.stopTimer !== undefined) {
    core.deps.clock.clearTimer(runtime.stopTimer);
  }
  const isStillStuck = (): boolean =>
    isCurrent(generation) && core.deps.registry.get(seat)?.state.kind === "stuck";
  const healAgain = (): void => {
    if (isStillStuck()) {
      scheduleStuckHeal(generation, options);
    }
  };
  runtime.stopTimer = core.deps.clock.setTimer(STUCK_SCOPE_HEAL_MS, () => {
    runtime.stopTimer = undefined;
    if (core.isDraining || !isStillStuck()) {
      return;
    }
    runtime.pendingStop = invokeScopeStop(generation, options.scope, undefined).then(
      (outcome) => {
        if (outcome === "failed") {
          healAgain();
        } else {
          options.onEvent({ kind: "scopeStopped", outcome });
        }
        return outcome;
      },
      (stopError: unknown): "failed" => {
        core.deps.logger.warn("stuck scope heal threw", {
          seat,
          scope: options.scope,
          stopError: String(stopError),
        });
        healAgain();
        return "failed";
      },
    );
  });
}
