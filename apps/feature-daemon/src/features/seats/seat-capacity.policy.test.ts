import { describe, expect, test } from "bun:test";
import { parseScopeName } from "#kernel/scope-name.ts";
import {
  absent,
  awaiting,
  CLEAN_EXIT,
  killing,
  liveScoped,
  removed,
  SCOPE,
  settled,
  spawning,
  stuck,
} from "./_seat-lifecycle-states.ts";
import { describeCapacityRefusal, isCapacityOpen, occupiesCapacity } from "./seat-capacity.policy.ts";

/** How the refusals' host says to end scopes by hand. */
const byHand = (scopes: readonly string[]): string => `stop-by-hand ${scopes.join(" ")}`;

describe("seat capacity", () => {
  test("an unknown survivor count never grants a new slot, even with no previously observed survivors", () => {
    const count = { occupied: [], survivors: [], maxSeats: 1, isSurvivorSetKnown: false };
    expect(isCapacityOpen(count)).toBe(false);
    expect(describeCapacityRefusal(count, byHand)).toContain("survivor scope count is unknown");
  });

  test("the refusal names the occupancy and how to reclaim survivors", () => {
    const survivor = parseScopeName("seatd-spawn-eli-1-00000001.scope");
    if (!survivor.ok) {
      throw new Error("invalid survivor scope");
    }
    const occupied = [
      absent,
      spawning,
      liveScoped,
      killing({ scope: SCOPE, attempts: 1, isConfirmed: false }),
      awaiting({ exit: CLEAN_EXIT, deferredStamp: "natural", attempts: 1 }),
      stuck,
      settled,
      removed,
    ].filter(occupiesCapacity);
    expect(occupied.map((state) => state.kind)).toEqual([
      "spawning",
      "live",
      "killing",
      "exitedAwaitingScope",
      "stuck",
    ]);
    const count = { occupied, survivors: [survivor.value], maxSeats: 6 };
    expect(isCapacityOpen(count)).toBe(false);
    expect(isCapacityOpen({ ...count, survivors: [] })).toBe(true);
    expect(isCapacityOpen({ ...count, survivors: [], maxSeats: 5 })).toBe(false);
    expect(describeCapacityRefusal(count, byHand)).toBe(
      "SEAT_CAPACITY_EXHAUSTED: 5/6 seats occupied (3 live, 2 exited-with-pending-scope) + 1 " +
        "prior-generation scope(s) still live; reclaim with: stop-by-hand " +
        "seatd-spawn-eli-1-00000001.scope",
    );
  });
});
