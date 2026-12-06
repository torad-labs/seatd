import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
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

export function runScopeStop(
  generation: SeatGeneration,
  options: { readonly stop: ScopeStop; onEvent(event: SeatLifecycleEvent): void },
): Promise<ScopeStopOutcome> {
  const leader = liveLeaderOf(generation.core.deps.registry.get(generation.seat)?.state);
  return invokeScopeStop(generation, options.stop.scope, leader).then(
    (outcome) => {
      options.onEvent(scopeStopEvent(outcome, options.stop));
      return outcome;
    },
    (error: unknown): "failed" => {
      generation.core.deps.logger.warn("stopping a seat's scope threw", {
        seat: generation.seat,
        scope: options.stop.scope,
        attempt: options.stop.attempt,
        error: String(error),
      });
      options.onEvent({
        kind: "scopeStopFailed",
        reason: `the stop of ${options.stop.scope} threw, attempt ${options.stop.attempt}: ${String(error)}`,
      });
      return "failed";
    },
  );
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
