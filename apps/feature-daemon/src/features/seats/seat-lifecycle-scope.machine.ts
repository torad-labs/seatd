import type { ScopeName } from "#kernel/scope-name.ts";
import {
  type ScopeStopLimits,
  type SeatEffect,
  type SeatExit,
  type SeatLifecycleEvent,
  type SeatState,
  type SeatTransition,
  UNOBSERVED_EXIT,
} from "./seat.types.ts";

function toStuck(
  state: StateOf<"killing" | "exitedAwaitingScope">,
  options: { scope: ScopeName; exit: SeatExit },
): SeatTransition {
  return {
    state: { kind: "stuck", seat: state.seat, scope: options.scope, exit: options.exit },
    effects: [
      // A stop that never confirms is no proof the scope is empty, so never a natural ending (`pty/Lifecycle.kt:1190`).
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: options.exit },
      { kind: "closeScreen" },
    ],
  };
}

function hasAttemptsLeft(attempts: number, limits: ScopeStopLimits): boolean {
  return attempts < limits.attemptLimit;
}

/**
 * The process of a killed seat exited, or its leader is gone with no exit delivered. The seat ends with the exit the
 * process reported, or with none claimed when its leader only vanished. A scoped seat whose stop has not confirmed
 * keeps its name blocked until it does, as the legacy keeps the handle (`pty/Lifecycle.kt:1098-1102`). A vanished
 * leader ends a killed seat the way an exit does; the legacy reconciles a killed handle the same
 * (`pty/Lifecycle.kt:1508-1531`, `removeKilledHandleIfSafe`).
 */
function exitFromKilling(
  state: StateOf<"killing">,
  event: Extract<SeatLifecycleEvent, { readonly kind: "processExited" | "leaderVanished" }>,
): SeatTransition {
  let exit = UNOBSERVED_EXIT;
  if (event.kind === "processExited") {
    ({ exit } = event);
  }
  if (state.scope === undefined || state.isScopeStopConfirmed) {
    return settle(state, exit);
  }
  return {
    state: {
      kind: "exitedAwaitingScope",
      seat: state.seat,
      scope: state.scope,
      exit,
      deferredStamp: undefined,
      scopeStopAttempts: state.scopeStopAttempts,
      scopeStops: state.scopeStops,
    },
    effects: [],
  };
}

/** The stamp a natural exit deferred until its scope was proven empty, as the effects that write it. */
function deferredStampEffects(
  deferredStamp: StateOf<"exitedAwaitingScope">["deferredStamp"],
): readonly SeatEffect[] {
  if (deferredStamp === undefined) {
    return [];
  }
  return [{ kind: "stampEpisode", reason: deferredStamp, cause: undefined }];
}

export function rejected(state: SeatState, event: SeatLifecycleEvent): SeatTransition {
  return { state, effects: [{ kind: "rejected", event: event.kind, state: state.kind }] };
}

export function settle(
  seat: StateOf<"live" | "killing" | "exitedAwaitingScope">,
  exit: SeatExit,
): SeatTransition {
  return {
    state: { kind: "settled", seat: seat.seat, exit },
    effects: [{ kind: "publishExit", exit }, { kind: "closeScreen" }],
  };
}

export function fromKilling(state: StateOf<"killing">, event: SeatLifecycleEvent): SeatTransition {
  if (event.kind === "processExited" || event.kind === "leaderVanished") {
    return exitFromKilling(state, event);
  }
  if (state.scope === undefined || state.isScopeStopConfirmed) {
    return rejected(state, event);
  }
  if (event.kind === "scopeStopped") {
    return { state: { ...state, isScopeStopConfirmed: true }, effects: [] };
  }
  if (event.kind !== "scopeStopFailed") {
    return rejected(state, event);
  }
  if (!hasAttemptsLeft(state.scopeStopAttempts, state.scopeStops)) {
    return toStuck(state, { scope: state.scope, exit: UNOBSERVED_EXIT });
  }
  const attempt = state.scopeStopAttempts + 1;
  return {
    state: { ...state, scopeStopAttempts: attempt },
    // The leader is signaled as damage control while the stop is retried (`pty/Lifecycle.kt:1207-1217`).
    effects: [
      { kind: "killProcess" },
      { kind: "scheduleScopeStop", scope: state.scope, attempt, delayMs: state.scopeStops.retryDelayMs },
    ],
  };
}

export function fromExitedAwaitingScope(
  state: StateOf<"exitedAwaitingScope">,
  event: SeatLifecycleEvent,
): SeatTransition {
  switch (event.kind) {
    case "scopeStopped": {
      const settled = settle(state, state.exit);
      return {
        state: settled.state,
        effects: [...deferredStampEffects(state.deferredStamp), ...settled.effects],
      };
    }
    case "scopeStopFailed": {
      if (!hasAttemptsLeft(state.scopeStopAttempts, state.scopeStops)) {
        return toStuck(state, { scope: state.scope, exit: state.exit });
      }
      const attempt = state.scopeStopAttempts + 1;
      return {
        state: { ...state, scopeStopAttempts: attempt },
        effects: [
          { kind: "scheduleScopeStop", scope: state.scope, attempt, delayMs: state.scopeStops.retryDelayMs },
        ],
      };
    }
    default:
      return rejected(state, event);
  }
}

export type StateOf<K extends SeatState["kind"]> = Extract<SeatState, { readonly kind: K }>;
