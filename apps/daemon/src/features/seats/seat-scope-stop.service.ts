import type { Membership } from "@seatd/host/containment-membership.port";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import { endedByHandle, killStuckLeader, leaderLeftBy, leaderToStop } from "./seat-leader-stop.service.ts";
import type { ScopeStopOutcome } from "./seat-scopes.port.ts";
import { settleAnsweredKill } from "./seat-unreported-kill.service.ts";

/** How often a stuck seat tries again in the background to end what it left, once fast retries give up. */
const STUCK_SCOPE_HEAL_MS = 30_000;

/** A stop the machine asked for: which scope, undefined for a seat with none, and which attempt it is. */
interface ScopeStop {
  readonly scope: ScopeName | undefined;
  readonly attempt: number;
}

/** What a stop is of, as its failure names it. */
function targetOf(stop: ScopeStop): string {
  return stop.scope ?? "the seat's leader";
}

function scopeStopEvent(outcome: ScopeStopOutcome, stop: ScopeStop): SeatLifecycleEvent {
  if (outcome === "failed") {
    return {
      kind: "scopeStopFailed",
      reason: `the stop of ${targetOf(stop)} failed, attempt ${stop.attempt}`,
    };
  }
  return { kind: "scopeStopped", outcome };
}

/** Stops the seat's scope. A seat with none answers `gone`, as one whose scope was collected: its leader is what is left. */
function invokeScopeStop(
  generation: SeatGeneration,
  scope: ScopeName | undefined,
  leader: number | undefined,
): Promise<ScopeStopOutcome> {
  if (scope === undefined) {
    return Promise.resolve("gone");
  }
  try {
    return generation.core.deps.scopes.stop(scope, leader);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Ends a leader a stop of its scope left, and answers for both. One now inside its scope had it made since, so that
 * scope's stop is asked again, and may leave the leader once more. Any other, still entering, outside, or one the host
 * cannot place, is ended through its own handle: where it is placed proves nothing of its death, as one the holder's end
 * reparented reads outside its scope and may still enter it. Then the scope is stopped a last time, for whatever the
 * leader made meanwhile, and its having none leaves the answer to how the leader ended.
 */
async function endLeaderLeft(
  generation: SeatGeneration,
  scope: ScopeName | undefined,
  placed: Membership,
): Promise<ScopeStopOutcome> {
  if (placed === "inside") {
    const outcome = await invokeScopeStop(generation, scope, leaderToStop(generation));
    if (leaderLeftBy(generation, { scope, outcome }) === undefined) {
      return outcome;
    }
  }
  const ended = await endedByHandle(generation);
  if (ended === "failed") {
    return ended;
  }
  const after = await invokeScopeStop(generation, scope, undefined);
  if (after === "gone") {
    return ended;
  }
  return after;
}

/**
 * One try to end what a stuck seat left: its scope, and its leader where that stop leaves it. `failed` until both have.
 * The scope's stop names no leader: the seat let its process go, so nothing told it of the leader's end, and the pid may
 * be another process's by now. The leader is ended by its own life.
 */
async function endedStuck(
  generation: SeatGeneration,
  scope: ScopeName | undefined,
): Promise<ScopeStopOutcome> {
  const outcome = await invokeScopeStop(generation, scope, undefined);
  if (leaderLeftBy(generation, { scope, outcome }) === undefined) {
    return outcome;
  }
  await killStuckLeader(generation);
  if (leaderLeftBy(generation, { scope, outcome }) === undefined) {
    return outcome;
  }
  return "failed";
}

export function runScopeStop(
  generation: SeatGeneration,
  options: { readonly stop: ScopeStop; onEvent(event: SeatLifecycleEvent): void },
): Promise<ScopeStopOutcome> {
  const { stop } = options;
  const answer = (outcome: ScopeStopOutcome): ScopeStopOutcome => {
    options.onEvent(scopeStopEvent(outcome, stop));
    generation.runtime.process?.checkExited?.();
    settleAnsweredKill(generation, options.onEvent);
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
      reason: `the stop of ${targetOf(stop)} threw, attempt ${stop.attempt}: ${String(error)}`,
    });
    return "failed";
  };
  // Answered in the step the stop settles in, unless that leaves the leader to be ended too. For a seat with no scope
  // nothing was stopped yet, so its leader is ended unless its recorded life has: that no process is seen with its pid
  // proves less than its own handle does.
  const settle = async (outcome: ScopeStopOutcome): Promise<ScopeStopOutcome> => {
    const placed = leaderLeftBy(generation, { scope: stop.scope, outcome });
    const isBareLeaderLeft = stop.scope === undefined && leaderToStop(generation) !== undefined;
    if (placed === undefined && !isBareLeaderLeft) {
      return answer(outcome);
    }
    try {
      return answer(await endLeaderLeft(generation, stop.scope, placed ?? "unknown"));
    } catch (error) {
      return threw(error);
    }
  };
  return invokeScopeStop(generation, stop.scope, leaderToStop(generation)).then(settle, threw);
}

export function scheduleScopeStop(
  generation: SeatGeneration,
  options: {
    readonly scope: ScopeName | undefined;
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
 * Arms the stuck seat's background heal: a try to end what it left every `STUCK_SCOPE_HEAL_MS` until one has. A try that
 * fails, or that throws as a dropped bus call does, arms the next while the seat is still stuck and the daemon is not
 * stopping; only one that ended the scope and the leader, or a seat no longer stuck, ends the heal.
 */
export function scheduleStuckHeal(
  generation: SeatGeneration,
  options: { readonly scope: ScopeName | undefined; onEvent(event: SeatLifecycleEvent): void },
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
    runtime.pendingStop = endedStuck(generation, options.scope).then(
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
