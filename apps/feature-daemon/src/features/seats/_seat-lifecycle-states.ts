import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { DeferredStamp, SeatEffect, SeatLifecycleEvent, SeatState } from "./seat.types.ts";
import type { ScopeStopLimits } from "./seat-scope-stop.types.ts";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

function scopeNamed(raw: string): ScopeName {
  const parsed = parseScopeName(raw);
  if (!parsed.ok) {
    throw new Error(`bad scope name in test: ${raw}`);
  }
  return parsed.value;
}

const LIMITS: ScopeStopLimits = { attemptLimit: 5, retryDelayMs: 2000 };
const MINUTE_MS = 60_000;
/** How long before the seat spawned its spawn was requested, in ms. */
const REQUESTED_BEFORE_SPAWN_MS = 5;

export const SEAT = seatNamed("eli-7");
export const SCOPE = scopeNamed("seatd-spawn-eli-7-0a1b2c3d.scope");
/** The pid of the seat's process. */
export const LEADER_PID = 4242;
export const SPAWNED_AT = 1_000_000;
export const LATER: number = SPAWNED_AT + MINUTE_MS;
export const CLEAN_EXIT = { code: 0, signal: undefined };
/** The exits a killed process reports itself: the signal that ended it, as the host hands it over. */
export const SIGKILLED_EXIT = { code: undefined, signal: "SIGKILL" };
export const HUNG_UP_EXIT = { code: undefined, signal: "SIGHUP" };
export const VANISHED_CAUSE = "leader vanished without an observed process exit";

export const absent: SeatState = { kind: "absent", seat: SEAT };
export const spawning: SeatState = {
  kind: "spawning",
  seat: SEAT,
  requestedAt: SPAWNED_AT - REQUESTED_BEFORE_SPAWN_MS,
  scopeStops: LIMITS,
};
/** The seat live in `scope`, led by `pid`. */
export function live(scope: ScopeName | undefined, pid: number = LEADER_PID): SeatState {
  return { kind: "live", seat: SEAT, pid, scope, spawnedAt: SPAWNED_AT, scopeStops: LIMITS };
}
export const liveScoped: SeatState = live(SCOPE);
export const liveBare: SeatState = live(undefined);

/** The containment ended the scope that was running: a kill's stop landed. */
export const STOPPED: SeatLifecycleEvent = { kind: "scopeStopped", outcome: "stopped" };
/** The containment had nothing of that id: no stop was delivered, the scope was already empty. */
export const GONE: SeatLifecycleEvent = { kind: "scopeStopped", outcome: "gone" };
/** The stamp a kill whose delivery was confirmed writes. */
export const KILLED_STAMP: SeatEffect = { kind: "stampEpisode", reason: "killed", cause: undefined };
/** The exit a process that ended by SIGKILL reports, as a Linux wait status hands over the signal's number spelling. */
export const SIG9_EXIT = { code: undefined, signal: "SIG9" };

/** A kill in flight. `isStamped` is whether its episode already has its end; a kill stamps only on proof. */
export function killing(options: {
  scope: ScopeName | undefined;
  attempts: number;
  isConfirmed: boolean;
  /** The seat's program was replaced since the stop yet to answer was asked. */
  isOutdated?: boolean;
  isStamped?: boolean;
  /** The seat's leader, when it is not the one the seat began with. */
  pid?: number;
}): SeatState {
  return {
    kind: "killing",
    seat: SEAT,
    pid: options.pid ?? LEADER_PID,
    scope: options.scope,
    scopeStopAttempts: options.attempts,
    isScopeStopConfirmed: options.isConfirmed,
    isScopeStopOutdated: options.isOutdated ?? false,
    isStamped: options.isStamped ?? false,
    scopeStops: LIMITS,
  };
}

export function awaiting(options: {
  exit: { code: number | undefined; signal: string | undefined };
  /** The stamp that waits for the scope to be proven empty: `"natural"`, or a full stamp when a kill is in flight. */
  deferredStamp: "natural" | DeferredStamp | undefined;
  attempts: number;
  /** A kill is in flight whose delivery no stop has confirmed: a stop that ends the scope makes it `killed`. */
  isKillUnconfirmed?: boolean;
  /** The seat's program was replaced since the stop yet to answer was asked. */
  isOutdated?: boolean;
  /** The program the seat's caller started since its own ended. */
  pid?: number;
  /** The seat has no scope. */
  isBare?: boolean;
}): SeatState {
  const { deferredStamp: requested } = options;
  let scope: ScopeName | undefined = SCOPE;
  if (options.isBare === true) {
    scope = undefined;
  }
  let deferredStamp: DeferredStamp | undefined;
  if (requested === "natural") {
    deferredStamp = { reason: "natural", cause: undefined };
  } else {
    deferredStamp = requested;
  }
  return {
    kind: "exitedAwaitingScope",
    seat: SEAT,
    pid: options.pid,
    scope,
    exit: options.exit,
    deferredStamp,
    isKillUnconfirmed: options.isKillUnconfirmed ?? false,
    scopeStopAttempts: options.attempts,
    isScopeStopOutdated: options.isOutdated ?? false,
    scopeStops: LIMITS,
  };
}

export const settled: SeatState = { kind: "settled", seat: SEAT, exit: CLEAN_EXIT };
export const stuck: SeatState = {
  kind: "stuck",
  seat: SEAT,
  pid: undefined,
  scope: SCOPE,
  exit: CLEAN_EXIT,
};
export const removed: SeatState = { kind: "removed", seat: SEAT };

export function spawnRequested(verdicts: {
  isCapacityOpen: boolean;
  isProviderTrusted: boolean;
  isIsolated?: boolean;
}): SeatLifecycleEvent {
  return {
    kind: "spawnRequested",
    at: SPAWNED_AT - REQUESTED_BEFORE_SPAWN_MS,
    ...verdicts,
    scopeStops: LIMITS,
  };
}

export function exited(
  exit: { code: number | undefined; signal: string | undefined },
  at = LATER,
): SeatLifecycleEvent {
  return { kind: "processExited", at, exit };
}

/** The terminal holder handed this daemon a seat's process that an earlier daemon spawned. */
export function adopted(scope: ScopeName | undefined, isIsolated = false): SeatLifecycleEvent {
  return { kind: "adopted", isIsolated, pid: LEADER_PID, scope, spawnedAt: SPAWNED_AT, scopeStops: LIMITS };
}

export interface Row {
  readonly name: string;
  readonly from: SeatState;
  readonly event: SeatLifecycleEvent;
  readonly to: SeatState;
  readonly effects: readonly SeatEffect[];
}

export function rejection(from: SeatState, event: SeatLifecycleEvent): Row {
  return {
    name: `${from.kind} rejects ${event.kind}`,
    from,
    event,
    to: from,
    effects: [{ kind: "rejected", event: event.kind, state: from.kind }],
  };
}
