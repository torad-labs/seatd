import type { ScopeName } from "#kernel/scope-name.ts";
import {
  type DeferredStamp,
  LEADER_VANISHED_CAUSE,
  PROVEN_UNSEEN_EXIT,
  type SeatEffect,
  type SeatExit,
  type SeatLifecycleEvent,
  type SeatState,
  type SeatTransition,
  UNOBSERVED_EXIT,
} from "./seat.types.ts";
import { classifySeatExit } from "./seat-exit.policy.ts";
import type { ScopeStopProgress } from "./seat-scope-stop.types.ts";

/** What a stop that did not fail says of a seat's scope. */
type ScopeStopAnswer = Extract<SeatLifecycleEvent, { readonly kind: "scopeStopped" }>["outcome"];

/** The stamp a kill whose delivery is proved writes. */
const KILLED_STAMP: SeatEffect = Object.freeze({ kind: "stampEpisode", reason: "killed", cause: undefined });

function toStuck(
  state: StateOf<"killing" | "exitedAwaitingScope">,
  options: { pid: number | undefined; scope: ScopeName | undefined; exit: SeatExit },
): SeatTransition {
  return {
    state: { kind: "stuck", seat: state.seat, ...options },
    effects: [
      // A stop that never confirms is no proof the scope is empty, so never a natural ending (`pty/Lifecycle.kt:1190`).
      { kind: "stampEpisode", reason: "faultTruncated", cause: undefined },
      { kind: "publishExit", exit: options.exit },
      { kind: "closeScreen" },
    ],
  };
}

/**
 * The next try of a stop of the seat's scope that failed; undefined once every try has. Where the seat's program was
 * replaced since the failed one was asked, the next is the first for the program it has now.
 */
function nextAttempt(stop: ScopeStopProgress): number | undefined {
  let failed = stop.scopeStopAttempts;
  if (stop.isScopeStopOutdated) {
    failed = 0;
  }
  if (failed >= stop.scopeStops.attemptLimit) {
    return undefined;
  }
  return failed + 1;
}

/** Whether an exit is the SIGKILL a kill sends, by its name or by the number a bare signal is spelled with. */
function isSigkillExit(exit: SeatExit): boolean {
  return exit.signal === "SIGKILL" || exit.signal === "SIG9";
}

/**
 * What a killed seat's end was, from the exit alone, when no stop has proved the kill landed. A scopeless seat's exit
 * by the SIGKILL it was sent is the proof. Anything else is what the exit says it was, so a process that ended on its
 * own before the kill landed is not recorded as killed; a leader that only vanished is a truncation.
 */
function endOfKilledSeat(
  state: StateOf<"killing">,
  event: Extract<SeatLifecycleEvent, { readonly kind: "processExited" | "leaderVanished" }>,
): DeferredStamp {
  if (event.kind === "leaderVanished") {
    return { reason: "faultTruncated", cause: event.cause ?? LEADER_VANISHED_CAUSE };
  }
  if (state.scope === undefined && isSigkillExit(event.exit)) {
    return { reason: "killed", cause: undefined };
  }
  const { reason, cause } = classifySeatExit(event.exit, {
    uptimeMs: undefined,
    isMemoryCapHeld: event.isMemoryCapHeld,
  });
  return { reason, cause };
}

function stampEffects(stamp: DeferredStamp | undefined): readonly SeatEffect[] {
  if (stamp === undefined) {
    return [];
  }
  return [{ kind: "stampEpisode", reason: stamp.reason, cause: stamp.cause }];
}

/**
 * The process of a killed seat exited, or its leader is gone with no exit delivered. The seat ends with the exit the
 * process reported, or with none claimed when its leader only vanished. A kill that no stop has proved landed is
 * stamped as the exit shows. A scoped seat whose stop has not answered waits for it, keeping that stamp as a candidate
 * a landed stop turns into `killed`, and keeps its name blocked until it does, as the legacy keeps the handle
 * (`pty/Lifecycle.kt:1098-1102`). A vanished leader ends a killed seat the way an exit does; the legacy reconciles a
 * killed handle the same (`pty/Lifecycle.kt:1508-1531`, `removeKilledHandleIfSafe`). Its end is proven, though no one
 * saw it, only where its recorded life has ended and a stop answered for its scope, `stopped` or `gone`: no unit and
 * no leader left to make one. A leader placed outside proves nothing.
 */
function exitFromKilling(
  state: StateOf<"killing">,
  event: Extract<SeatLifecycleEvent, { readonly kind: "processExited" | "leaderVanished" }>,
): SeatTransition {
  let exit = UNOBSERVED_EXIT;
  if (event.kind === "processExited") {
    ({ exit } = event);
  } else if (event.isLifeEnded === true && state.isScopeStopConfirmed) {
    exit = PROVEN_UNSEEN_EXIT;
  }
  let end: DeferredStamp | undefined;
  if (!state.isStamped) {
    end = endOfKilledSeat(state, event);
  }
  if (state.scope === undefined || state.isScopeStopConfirmed) {
    const settled = settle(state, exit);
    return { state: settled.state, effects: [...stampEffects(end), ...settled.effects] };
  }
  return {
    state: {
      kind: "exitedAwaitingScope",
      seat: state.seat,
      pid: undefined,
      scope: state.scope,
      exit,
      deferredStamp: end,
      isKillUnconfirmed: end !== undefined,
      scopeStopAttempts: state.scopeStopAttempts,
      isScopeStopOutdated: state.isScopeStopOutdated,
      scopeStops: state.scopeStops,
    },
    effects: [],
  };
}

/** The stop of a seat, started over for a program the last one was not asked of. */
function firstStopOf(scope: ScopeName | undefined): SeatEffect {
  return { kind: "stopScope", scope, attempt: 1 };
}

/**
 * A stop answered for a kill. One that ended the scope or the leader proves the kill landed, so `killed` is stamped now, since the
 * exit may never be observed. One that found nothing to stop (`gone`) delivered nothing, and the exit's own evidence
 * decides when it comes. The stop starts over where the seat's program was replaced since it was asked.
 */
function stopAnsweredFor(state: StateOf<"killing">, outcome: ScopeStopAnswer): SeatTransition {
  const effects: SeatEffect[] = [];
  if (outcome === "stopped" && !state.isStamped) {
    effects.push(KILLED_STAMP);
  }
  const isStamped = state.isStamped || outcome === "stopped";
  if (state.isScopeStopOutdated) {
    return {
      state: { ...state, isStamped, scopeStopAttempts: 1, isScopeStopOutdated: false },
      effects: [...effects, firstStopOf(state.scope)],
    };
  }
  return { state: { ...state, isStamped, isScopeStopConfirmed: true }, effects };
}

/**
 * The stamp an exit deferred until its scope was proven empty, as the effects that write it. A kill no stop had yet
 * confirmed gives way to `killed` when a stop ended the scope.
 */
function deferredStampEffects(
  state: StateOf<"exitedAwaitingScope">,
  event: Extract<SeatLifecycleEvent, { readonly kind: "scopeStopped" }>,
): readonly SeatEffect[] {
  if (state.deferredStamp === undefined) {
    return [];
  }
  if (state.isKillUnconfirmed && event.outcome === "stopped") {
    return [KILLED_STAMP];
  }
  return stampEffects(state.deferredStamp);
}

/**
 * The scope of an ended seat was stopped, so the seat settles. Where its program was replaced since that stop was asked
 * the stop starts over first, for the next program and what it started, and a kill it proved is stamped now.
 */
function stopAnsweredForEnded(
  state: StateOf<"exitedAwaitingScope">,
  event: Extract<SeatLifecycleEvent, { readonly kind: "scopeStopped" }>,
): SeatTransition {
  if (!state.isScopeStopOutdated) {
    const settled = settle(state, state.exit);
    return {
      state: settled.state,
      effects: [...deferredStampEffects(state, event), ...settled.effects],
    };
  }
  const startedOver = { ...state, scopeStopAttempts: 1, isScopeStopOutdated: false };
  if (state.isKillUnconfirmed && event.outcome === "stopped") {
    return {
      state: { ...startedOver, deferredStamp: undefined, isKillUnconfirmed: false },
      effects: [KILLED_STAMP, firstStopOf(state.scope)],
    };
  }
  return { state: startedOver, effects: [firstStopOf(state.scope)] };
}

/**
 * A pipe seat's program was replaced after the seat was killed: its caller was between two programs as the kill landed,
 * or went back to the one before. The kill ends that program too, so the seat ends only once it has: a stop that
 * answered already starts over, and one yet to answer does once it has.
 */
function replacedInKilling(
  state: StateOf<"killing">,
  event: Extract<SeatLifecycleEvent, { readonly kind: "leaderReplaced" }>,
): SeatTransition {
  const moved: StateOf<"killing"> = { ...state, pid: event.pid };
  const move: SeatEffect = { kind: "replaceProcessPid", pid: event.pid };
  if (!state.isScopeStopConfirmed) {
    return { state: { ...moved, isScopeStopOutdated: true }, effects: [move] };
  }
  return {
    state: { ...moved, scopeStopAttempts: 1, isScopeStopConfirmed: false },
    effects: [move, firstStopOf(state.scope)],
  };
}

/**
 * A stop failed for a kill, or one that answered left a leader nothing proves ended: the whole stop is tried again, and
 * the seat is stuck once every try has failed.
 */
function stopFailedFor(state: StateOf<"killing">): SeatTransition {
  const attempt = nextAttempt(state);
  if (attempt === undefined) {
    return toStuck(state, { pid: state.pid, scope: state.scope, exit: UNOBSERVED_EXIT });
  }
  return {
    state: { ...state, scopeStopAttempts: attempt, isScopeStopConfirmed: false, isScopeStopOutdated: false },
    // The leader is signaled as damage control while the stop is retried (`pty/Lifecycle.kt:1207-1217`).
    effects: [
      { kind: "killProcess" },
      { kind: "scheduleScopeStop", scope: state.scope, attempt, delayMs: state.scopeStops.retryDelayMs },
    ],
  };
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
  if (event.kind === "leaderReplaced") {
    return replacedInKilling(state, event);
  }
  if (event.kind === "scopeStopFailed") {
    return stopFailedFor(state);
  }
  if (event.kind === "scopeStopped" && !state.isScopeStopConfirmed) {
    return stopAnsweredFor(state, event.outcome);
  }
  return rejected(state, event);
}

export function fromExitedAwaitingScope(
  state: StateOf<"exitedAwaitingScope">,
  event: SeatLifecycleEvent,
): SeatTransition {
  switch (event.kind) {
    case "scopeStopped":
      return stopAnsweredForEnded(state, event);
    case "scopeStopFailed": {
      const attempt = nextAttempt(state);
      if (attempt === undefined) {
        return toStuck(state, { pid: state.pid, scope: state.scope, exit: state.exit });
      }
      return {
        state: { ...state, scopeStopAttempts: attempt, isScopeStopOutdated: false },
        effects: [
          { kind: "scheduleScopeStop", scope: state.scope, attempt, delayMs: state.scopeStops.retryDelayMs },
        ],
      };
    }
    case "leaderReplaced":
      // The end stands. The stop starts over once it has answered, for the program started since.
      return { state: { ...state, pid: event.pid, isScopeStopOutdated: true }, effects: [] };
    case "killRequested":
      // The end stands, and the stop under way is what a kill asks for.
      return { state, effects: [] };
    default:
      return rejected(state, event);
  }
}

export type StateOf<K extends SeatState["kind"]> = Extract<SeatState, { readonly kind: K }>;
