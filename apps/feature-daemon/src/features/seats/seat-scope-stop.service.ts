import type { Clock } from "#kernel/clock.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatLifecycleEvent } from "./seat.types.ts";
import { isCurrent, type SeatGeneration } from "./seat-core.service.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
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

/** The seat's leader, while it lives and is still entering the scope: not moved into it, so systemd has no unit yet. */
function enteringLeaderOf(generation: SeatGeneration, scope: ScopeName): number | undefined {
  const { core, seat } = generation;
  const leader = liveLeaderOf(core.deps.registry.get(seat)?.state);
  if (leader === undefined || core.deps.membership.membership({ id: scope, leader }, leader) !== "entering") {
    return undefined;
  }
  return leader;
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
 * Ends a leader still entering its scope through its own handle, and answers once it has ended. A stop that finds no
 * unit does not keep `systemd-run` from making the scope and becoming the program afterwards, so only the leader's end
 * settles it. The scope's stop is then asked again for whatever the wrapper made; its "gone" counts as stopped only
 * where the handle confirmed the kill.
 */
async function stopEnteringLeader(generation: SeatGeneration, scope: ScopeName): Promise<ScopeStopOutcome> {
  const { core, runtime } = generation;
  const { process } = runtime;
  if (process === undefined) {
    return "gone";
  }
  // A Stop by episode already asking the same handle is the same kill: its answer is this one's.
  const isDelivered = await (runtime.exactStop ?? killedByHandle(process, core.deps.clock));
  await process.exited;
  const after = await invokeScopeStop(generation, scope, undefined);
  if (after === "gone" && isDelivered) {
    return "stopped";
  }
  return after;
}

export function runScopeStop(
  generation: SeatGeneration,
  options: { readonly stop: ScopeStop; onEvent(event: SeatLifecycleEvent): void },
): Promise<ScopeStopOutcome> {
  const { stop } = options;
  const answer = (outcome: ScopeStopOutcome): ScopeStopOutcome => {
    options.onEvent(scopeStopEvent(outcome, stop));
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
  const leader = liveLeaderOf(generation.core.deps.registry.get(generation.seat)?.state);
  // Every answer but one is given in the step the stop settles in. A stop that found no scope while the leader is
  // entering it has not found the scope gone, for the scope is not made yet: the leader's own end answers it.
  const settle = async (outcome: ScopeStopOutcome): Promise<ScopeStopOutcome> => {
    if (outcome !== "gone" || enteringLeaderOf(generation, stop.scope) === undefined) {
      return answer(outcome);
    }
    try {
      return answer(await stopEnteringLeader(generation, stop.scope));
    } catch (error) {
      return threw(error);
    }
  };
  return invokeScopeStop(generation, stop.scope, leader).then(settle, threw);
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
