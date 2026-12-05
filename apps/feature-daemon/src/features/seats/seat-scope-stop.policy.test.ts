import { describe, expect, test } from "bun:test";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type ScopeStopLimits, type SeatState, UNOBSERVED_EXIT } from "./seat.types.ts";
import { liveLeaderOf } from "./seat-scope-stop.policy.ts";

/** Which leader a scope's stop names: the seat's pid while its process may run, none once it has exited. */

const PID = 4242;
const LIMITS: ScopeStopLimits = { attemptLimit: 3, retryDelayMs: 100 };

function named(): { readonly seat: SeatName; readonly scope: ScopeName } {
  const seat = parseSeatName("policy-seat");
  const scope = parseScopeName("seatd-spawn-policy-seat-00000000.scope");
  if (!(seat.ok && scope.ok)) {
    throw new Error("the test's seat name or scope id is not one");
  }
  return { seat: seat.value, scope: scope.value };
}

describe("the leader a scope's stop names", () => {
  test("is the seat's pid while it is live or being killed", () => {
    const { seat, scope } = named();
    const live: SeatState = { kind: "live", seat, pid: PID, scope, spawnedAt: 0, scopeStops: LIMITS };
    const killing: SeatState = {
      kind: "killing",
      seat,
      pid: PID,
      scope,
      scopeStopAttempts: 1,
      isScopeStopConfirmed: false,
      isStamped: false,
      scopeStops: LIMITS,
    };
    expect([liveLeaderOf(live), liveLeaderOf(killing)]).toEqual([PID, PID]);
  });

  test("is none once the process exited, and none for a seat that is not known", () => {
    const { seat, scope } = named();
    const exited: SeatState = {
      kind: "exitedAwaitingScope",
      seat,
      scope,
      exit: UNOBSERVED_EXIT,
      deferredStamp: undefined,
      isKillUnconfirmed: false,
      scopeStopAttempts: 1,
      scopeStops: LIMITS,
    };
    expect([liveLeaderOf(exited), liveLeaderOf(undefined)]).toEqual([undefined, undefined]);
  });
});
