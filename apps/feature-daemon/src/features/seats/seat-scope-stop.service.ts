import type { Clock } from "#kernel/clock.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import { provesLeaderGone } from "./seat-membership.service.ts";
import { liveLeaderOf } from "./seat-scope-stop.policy.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";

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

/** Whether the seat's leader is proven gone from `scope`, by the one table every seat question uses. */
function isLeaderProvenGone(generation: SeatGeneration, scope: ScopeName, leader: number): boolean {
  return provesLeaderGone(generation.core.deps.membership.membership({ id: scope, leader }, leader));
}

/**
 * Settles once the leader is proven ended: its handle reports its exit; the seat's state no longer has it running, as
 * when another path read its end first; or its handle can no longer report it, the holder having stopped answering,
 * and it is proven gone from its scope. Each of those is an event this waits on; nothing is polled.
 */
function leaderEnded(generation: SeatGeneration, process: SeatProcess, scope: ScopeName): Promise<void> {
  const isProven = (): boolean => {
    const leader = runningLeaderOf(generation);
    return (
      leader === undefined ||
      (process.isReportable?.() === false && isLeaderProvenGone(generation, scope, leader))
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
 * Ends a killed seat whose stop has answered without the exit its process would report, once that report cannot come
 * as it happens, its holder having stopped answering, and its leader is proven gone from its scope: what is proven
 * then is that it ended, and nobody saw how. A process whose exit is reported, or a leader not proven gone, is left to
 * its exit.
 */
function endUnreportedKill(generation: SeatGeneration, onEvent: (event: SeatLifecycleEvent) => void): void {
  const state = generation.core.deps.registry.get(generation.seat)?.state;
  if (
    !isCurrent(generation) ||
    state?.kind !== "killing" ||
    !state.isScopeStopConfirmed ||
    state.scope === undefined
  ) {
    return;
  }
  if (generation.runtime.process?.isReportable?.() !== false) {
    return;
  }
  if (isLeaderProvenGone(generation, state.scope, state.pid)) {
    onEvent({ kind: "leaderVanished" });
  }
}

/** Sends SIGKILL through the process's own handle: true where delivery is confirmed. */
async function killedByHandle(process: SeatProcess, clock: Clock): Promise<boolean> {
  if (process.stopExact === undefined) {
    process.signal("SIGKILL");
    return false;
  }
  return await process.stopExact(clock);
}

/**
 * The one kill of the leader through its own handle: a kill already asking it, by this stop, another, or a Stop by
 * episode, is the same kill, and its answer is this one's. Its exit is classified once the delivery is known.
 */
async function sharedHandleKill(generation: SeatGeneration, process: SeatProcess): Promise<boolean> {
  const { core, runtime } = generation;
  if (runtime.exactStop !== undefined) {
    return await runtime.exactStop;
  }
  const delivery = killedByHandle(process, core.deps.clock);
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
  await leaderEnded(generation, process, scope);
  const after = await invokeScopeStop(generation, scope, undefined);
  if (after === "gone" && isDelivered) {
    return "stopped";
  }
  return after;
}

/**
 * What a "gone" from the scope's stop comes to while the seat's leader may still run. systemd having no unit says
 * only that none was there when it looked: `systemd-run` asks for the scope after it starts, and makes it even after
 * such a stop. So the "gone" counts only once the leader is proven ended, and each step follows the answer before it,
 * the leader's placement read after the stop answered. A leader proven gone from its scope (the one table every seat
 * question uses) leaves the "gone" as it is. A leader now inside its scope had it made since, so the scope's stop is
 * asked again. Any other leader, still entering or one the host cannot place, or one a second stop still finds no
 * unit for, is ended through its own handle, and the stop is answered at its exit.
 */
async function answerOfGone(
  generation: SeatGeneration,
  scope: ScopeName,
  leader: number,
): Promise<ScopeStopOutcome> {
  const placed = generation.core.deps.membership.membership({ id: scope, leader }, leader);
  if (provesLeaderGone(placed)) {
    return "gone";
  }
  if (placed === "inside") {
    const again = await invokeScopeStop(generation, scope, leader);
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
  // Every answer is given in the step the stop settles in, but a "gone" while the leader may still run: that one
  // counts only once the leader is proven ended (`answerOfGone`).
  const settle = async (outcome: ScopeStopOutcome): Promise<ScopeStopOutcome> => {
    const running = runningLeaderOf(generation);
    if (outcome !== "gone" || running === undefined) {
      return answer(outcome);
    }
    try {
      return answer(await answerOfGone(generation, stop.scope, running));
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

export { endUnreportedKill };
