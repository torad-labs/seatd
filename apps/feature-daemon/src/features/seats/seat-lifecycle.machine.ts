import type { ScopeName } from "#kernel/scope-name.ts";
import {
  type DeferredStamp,
  LEADER_VANISHED_CAUSE,
  type SeatEffect,
  type SeatExit,
  type SeatLifecycleEvent,
  type SeatState,
  type SeatTransition,
  UNOBSERVED_EXIT,
} from "./seat.types.ts";
import { classifySeatExit } from "./seat-exit.policy.ts";
import {
  fromExitedAwaitingScope,
  fromKilling,
  rejected,
  type StateOf,
  settle,
} from "./seat-lifecycle-scope.machine.ts";

type EventOf<K extends SeatLifecycleEvent["kind"]> = Extract<SeatLifecycleEvent, { readonly kind: K }>;

/** Every episode opens the same way, labeled or not: the labels are the extensions' to read. */
const EPISODE_EFFECTS: readonly SeatEffect[] = Object.freeze([
  { kind: "openEpisode" },
  { kind: "openScreen" },
  { kind: "extendEpisode" },
]);

/** What an adopted seat takes again: the token its tag holds and the screen its replay rebuilds. */
const ADOPTION_EFFECTS: readonly SeatEffect[] = Object.freeze([
  { kind: "restoreToken" },
  { kind: "restoreScreen" },
]);

/**
 * A seat the terminal holder kept goes live as it was: no token is minted, no episode opened and no
 * process started (20-terminal-holder.md section 6.2).
 */
function adoptionEffects(event: EventOf<"adopted">): readonly SeatEffect[] {
  if (event.isIsolated === true) {
    return [{ kind: "restoreScreen" }];
  }
  return ADOPTION_EFFECTS;
}
function tokenEffects(event: EventOf<"spawnRequested">): readonly SeatEffect[] {
  if (event.isIsolated === true) {
    return [];
  }
  return [{ kind: "mintToken" }];
}
function adopt(state: StateOf<"absent">, event: EventOf<"adopted">): SeatTransition {
  return {
    state: {
      kind: "live",
      seat: state.seat,
      pid: event.pid,
      scope: event.scope,
      spawnedAt: event.spawnedAt,
      scopeStops: event.scopeStops,
    },
    effects: adoptionEffects(event),
  };
}

function fromAbsent(state: StateOf<"absent">, event: SeatLifecycleEvent): SeatTransition {
  if (event.kind === "adopted") {
    return adopt(state, event);
  }
  if (event.kind !== "spawnRequested") {
    return rejected(state, event);
  }
  // Capacity is refused before trust, so a refusal costs no provider resolution (`server/Dispatch.kt:639-652`).
  if (!event.isCapacityOpen) {
    return { state, effects: [{ kind: "refuseSpawn", refusal: "capacityExhausted" }] };
  }
  if (!event.isProviderTrusted) {
    return { state, effects: [{ kind: "refuseSpawn", refusal: "providerUntrusted" }] };
  }
  return {
    state: {
      kind: "spawning",
      seat: state.seat,
      requestedAt: event.at,
      scopeStops: event.scopeStops,
    },
    effects: tokenEffects(event),
  };
}

function fromSpawning(state: StateOf<"spawning">, event: SeatLifecycleEvent): SeatTransition {
  switch (event.kind) {
    case "spawnFailed":
      return {
        state: { kind: "removed", seat: state.seat },
        effects: [{ kind: "revokeToken" }, { kind: "replySpawnFailed", reason: event.reason }],
      };
    case "spawnSucceeded":
      return {
        state: {
          kind: "live",
          seat: state.seat,
          pid: event.pid,
          scope: event.scope,
          spawnedAt: event.at,
          scopeStops: state.scopeStops,
        },
        effects: EPISODE_EFFECTS,
      };
    default:
      return rejected(state, event);
  }
}

function awaitScope(
  state: StateOf<"live">,
  options: {
    scope: ScopeName;
    exit: SeatExit;
    deferredStamp: DeferredStamp | undefined;
  },
): SeatState {
  return {
    kind: "exitedAwaitingScope",
    seat: state.seat,
    pid: undefined,
    ...options,
    isKillUnconfirmed: false,
    scopeStopAttempts: 1,
    isScopeStopOutdated: false,
    scopeStops: state.scopeStops,
  };
}

/**
 * A natural exit of a scoped seat waits for the scope to be proven empty before it is stamped, so a
 * surviving child cannot make it a false natural ending. Any other ending is stamped at once
 * (`events/SeatAttach.kt:340-377`).
 */
function exitFromLive(state: StateOf<"live">, event: EventOf<"processExited">): SeatTransition {
  const classification = classifySeatExit(event.exit, {
    uptimeMs: event.at - state.spawnedAt,
    isMemoryCapHeld: event.isMemoryCapHeld,
  });
  const stamp: SeatEffect = {
    kind: "stampEpisode",
    reason: classification.reason,
    cause: classification.cause,
  };
  if (state.scope === undefined) {
    const settled = settle(state, event.exit);
    return { state: settled.state, effects: [{ kind: "revokeToken" }, stamp, ...settled.effects] };
  }
  if (classification.reason === "natural") {
    return {
      state: awaitScope(state, {
        scope: state.scope,
        exit: event.exit,
        deferredStamp: { reason: "natural", cause: undefined },
      }),
      effects: [{ kind: "revokeToken" }, { kind: "stopScope", scope: state.scope, attempt: 1 }],
    };
  }
  return {
    state: awaitScope(state, { scope: state.scope, exit: event.exit, deferredStamp: undefined }),
    effects: [{ kind: "revokeToken" }, stamp, { kind: "stopScope", scope: state.scope, attempt: 1 }],
  };
}

function vanishFromLive(state: StateOf<"live">): SeatTransition {
  const stamp: SeatEffect = {
    kind: "stampEpisode",
    reason: "faultTruncated",
    cause: LEADER_VANISHED_CAUSE,
  };
  if (state.scope === undefined) {
    const settled = settle(state, UNOBSERVED_EXIT);
    return { state: settled.state, effects: [{ kind: "revokeToken" }, stamp, ...settled.effects] };
  }
  return {
    state: awaitScope(state, { scope: state.scope, exit: UNOBSERVED_EXIT, deferredStamp: undefined }),
    effects: [{ kind: "revokeToken" }, stamp, { kind: "stopScope", scope: state.scope, attempt: 1 }],
  };
}

/** How a kill stops the seat: the scope when it has one, else SIGKILL on the process. */
function stopEffectFor(scope: ScopeName | undefined): SeatEffect {
  if (scope === undefined) {
    return { kind: "killProcess" };
  }
  return { kind: "stopScope", scope, attempt: 1 };
}

/** A scoped seat's kill has made its first stop attempt; a scopeless seat's has made none. */
function firstStopAttempts(scope: ScopeName | undefined): 0 | 1 {
  if (scope === undefined) {
    return 0;
  }
  return 1;
}

/**
 * Kill and hard-cap share one path: stop the scope, or SIGKILL a scopeless seat; revoke. A hard cap stamps its
 * truncation at once, since it is the reason the seat is ending. A kill stamps nothing: asking is not a kill that
 * landed, so `killed` waits for proof, a stop that ended the scope or a SIGKILL exit, or is stamped now when the
 * process's own handle already confirmed the Stop.
 */
function killFromLive(
  state: StateOf<"live">,
  options: { stamp: SeatEffect | undefined; isAlreadyDelivered?: boolean | undefined },
): SeatTransition {
  const effects: SeatEffect[] = [];
  if (options.isAlreadyDelivered !== true) {
    effects.push(stopEffectFor(state.scope));
  }
  if (options.stamp !== undefined) {
    effects.push(options.stamp);
  }
  effects.push({ kind: "revokeToken" });
  return {
    state: {
      kind: "killing",
      seat: state.seat,
      pid: state.pid,
      scope: state.scope,
      scopeStopAttempts: firstStopAttempts(state.scope),
      isScopeStopConfirmed: false,
      isScopeStopOutdated: false,
      isStamped: options.stamp !== undefined,
      scopeStops: state.scopeStops,
    },
    effects,
  };
}

/**
 * A pipe seat's program was replaced under the seat (32-pipe-seats.md section 2.1): the seat stays live and keeps the
 * start it began at, since its episode is still the session it runs; only the pid the transcript is found by, and
 * signals go to, changes.
 */
function replacedFromLive(state: StateOf<"live">, event: EventOf<"leaderReplaced">): SeatTransition {
  return {
    state: { ...state, pid: event.pid },
    effects: [{ kind: "replaceProcessPid", pid: event.pid }],
  };
}

/** The stamp a kill request writes at once: `killed` only when the process's own handle already confirmed the Stop. */
function killStampFor(event: EventOf<"killRequested">): SeatEffect | undefined {
  if (event.isAlreadyDelivered === true) {
    return { kind: "stampEpisode", reason: "killed", cause: undefined };
  }
  return undefined;
}

function fromLive(state: StateOf<"live">, event: SeatLifecycleEvent): SeatTransition {
  switch (event.kind) {
    case "processExited":
      return exitFromLive(state, event);
    case "leaderReplaced":
      return replacedFromLive(state, event);
    case "killRequested":
      return killFromLive(state, {
        stamp: killStampFor(event),
        isAlreadyDelivered: event.isAlreadyDelivered,
      });
    case "leaderVanished":
      return vanishFromLive(state);
    case "backlogHardCap":
      return killFromLive(state, {
        stamp: { kind: "stampEpisode", reason: "faultTruncated", cause: event.cause },
      });
    default:
      return rejected(state, event);
  }
}

function fromSettled(state: StateOf<"settled">, event: SeatLifecycleEvent): SeatTransition {
  if (event.kind === "reaped") {
    return { state: { kind: "removed", seat: state.seat }, effects: [{ kind: "freeName" }] };
  }
  return rejected(state, event);
}

function fromStuck(state: StateOf<"stuck">, event: SeatLifecycleEvent): SeatTransition {
  if (event.kind === "scopeStopped") {
    return { state: { kind: "removed", seat: state.seat }, effects: [{ kind: "freeName" }] };
  }
  return rejected(state, event);
}

/**
 * The seat lifecycle (06-state-machines.md, section 1). Pure and total: an event that does not
 * apply returns the same state and one `rejected` effect. Exit is published only on entering
 * `settled` or `stuck`, and a seat enters one of them once.
 */
export function transitionSeat(state: SeatState, event: SeatLifecycleEvent): SeatTransition {
  switch (state.kind) {
    case "absent":
      return fromAbsent(state, event);
    case "spawning":
      return fromSpawning(state, event);
    case "live":
      return fromLive(state, event);
    case "killing":
      return fromKilling(state, event);
    case "exitedAwaitingScope":
      return fromExitedAwaitingScope(state, event);
    case "settled":
      return fromSettled(state, event);
    case "stuck":
      return fromStuck(state, event);
    case "removed":
      return rejected(state, event);
    default: {
      const unreachable: never = state;
      throw new Error(`unhandled seat state: ${JSON.stringify(unreachable)}`);
    }
  }
}
