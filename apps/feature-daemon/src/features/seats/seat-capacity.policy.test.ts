import { describe, expect, test } from "bun:test";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import type { SeatState } from "./seat.types.ts";
import { describeCapacityRefusal, isCapacityOpen, occupiesCapacity } from "./seat-capacity.policy.ts";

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

const SEAT = seatNamed("eli-1");
const SCOPE = scopeNamed("seatd-spawn-eli-1-00000001.scope");
const LIMITS = { attemptLimit: 5, retryDelayMs: 2000 };
const EXIT = { code: 0, signal: undefined };
/** The ceiling the capacity tests count against. */
const CEILING = 3;

const states: readonly { readonly state: SeatState; readonly isOccupying: boolean }[] = [
  { state: { kind: "absent", seat: SEAT }, isOccupying: false },
  {
    state: {
      kind: "spawning",
      seat: SEAT,
      requestedAt: 0,
      scopeStops: LIMITS,
    },
    isOccupying: true,
  },
  {
    state: { kind: "live", seat: SEAT, pid: 1, scope: SCOPE, spawnedAt: 0, scopeStops: LIMITS },
    isOccupying: true,
  },
  {
    state: {
      kind: "killing",
      seat: SEAT,
      pid: 1,
      scope: SCOPE,
      scopeStopAttempts: 1,
      isScopeStopConfirmed: false,
      isStamped: false,
      scopeStops: LIMITS,
    },
    isOccupying: true,
  },
  {
    state: {
      kind: "exitedAwaitingScope",
      seat: SEAT,
      scope: SCOPE,
      exit: EXIT,
      deferredStamp: { reason: "natural", cause: undefined },
      isKillUnconfirmed: false,
      scopeStopAttempts: 1,
      scopeStops: LIMITS,
    },
    isOccupying: true,
  },
  { state: { kind: "settled", seat: SEAT, exit: EXIT }, isOccupying: false },
  { state: { kind: "stuck", seat: SEAT, scope: SCOPE, exit: EXIT }, isOccupying: true },
  { state: { kind: "removed", seat: SEAT }, isOccupying: false },
];

function slotVerb(isOccupying: boolean): "holds" | "does not hold" {
  if (isOccupying) {
    return "holds";
  }
  return "does not hold";
}

/** How the refusals' host says to end scopes by hand. */
const byHand = (scopes: readonly string[]): string => `stop-by-hand ${scopes.join(" ")}`;

describe("seat capacity", () => {
  test("an unknown survivor count never grants a new slot, even with no previously observed survivors", () => {
    const count = { occupied: [], survivors: [], maxSeats: CEILING, isSurvivorSetKnown: false };
    expect(isCapacityOpen(count)).toBe(false);
    expect(describeCapacityRefusal(count, byHand)).toContain("survivor scope count is unknown");
  });

  for (const row of states) {
    test(`a ${row.state.kind} seat ${slotVerb(row.isOccupying)} a slot`, () => {
      expect(occupiesCapacity(row.state)).toBe(row.isOccupying);
    });
  }

  test("capacity is open below the ceiling and closed at it", () => {
    const live = states.filter((row) => row.isOccupying).map((row) => row.state);
    expect(isCapacityOpen({ occupied: live.slice(0, CEILING - 1), survivors: [], maxSeats: CEILING })).toBe(
      true,
    );
    expect(isCapacityOpen({ occupied: live.slice(0, CEILING), survivors: [], maxSeats: CEILING })).toBe(
      false,
    );
  });

  test("survivor scopes count toward the ceiling", () => {
    const live = states.filter((row) => row.isOccupying).map((row) => row.state);
    expect(
      isCapacityOpen({ occupied: live.slice(0, CEILING - 1), survivors: [SCOPE], maxSeats: CEILING }),
    ).toBe(false);
  });

  test("the refusal names the occupancy and how to reclaim survivors", () => {
    const occupied = states.filter((row) => row.isOccupying).map((row) => row.state);
    expect(describeCapacityRefusal({ occupied, survivors: [SCOPE], maxSeats: 5 }, byHand)).toBe(
      "SEAT_CAPACITY_EXHAUSTED: 5/5 seats occupied (3 live, 2 exited-with-pending-scope) + 1 " +
        "prior-generation scope(s) still live; reclaim with: stop-by-hand " +
        "seatd-spawn-eli-1-00000001.scope",
    );
  });
});
