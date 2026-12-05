import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { ScopeStopLimits, SeatEffect, SeatLifecycleEvent, SeatState } from "./seat.types.ts";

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
export const liveScoped: SeatState = {
  kind: "live",
  seat: SEAT,
  pid: 4242,
  scope: SCOPE,
  spawnedAt: SPAWNED_AT,
  scopeStops: LIMITS,
};
export const liveBare: SeatState = { ...liveScoped, scope: undefined };

export function killing(options: {
  scope: ScopeName | undefined;
  attempts: number;
  isConfirmed: boolean;
}): SeatState {
  return {
    kind: "killing",
    seat: SEAT,
    pid: 4242,
    scope: options.scope,
    scopeStopAttempts: options.attempts,
    isScopeStopConfirmed: options.isConfirmed,
    scopeStops: LIMITS,
  };
}

export function awaiting(options: {
  exit: { code: number | undefined; signal: string | undefined };
  deferredStamp: "natural" | undefined;
  attempts: number;
}): SeatState {
  return {
    kind: "exitedAwaitingScope",
    seat: SEAT,
    scope: SCOPE,
    exit: options.exit,
    deferredStamp: options.deferredStamp,
    scopeStopAttempts: options.attempts,
    scopeStops: LIMITS,
  };
}

export const settled: SeatState = { kind: "settled", seat: SEAT, exit: CLEAN_EXIT };
export const stuck: SeatState = { kind: "stuck", seat: SEAT, scope: SCOPE, exit: CLEAN_EXIT };
export const removed: SeatState = { kind: "removed", seat: SEAT };

export function spawnRequested(verdicts: {
  isCapacityOpen: boolean;
  isProviderTrusted: boolean;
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
export function adopted(scope: ScopeName | undefined): SeatLifecycleEvent {
  return { kind: "adopted", pid: 4242, scope, spawnedAt: SPAWNED_AT, scopeStops: LIMITS };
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
