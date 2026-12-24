import { expect, test } from "bun:test";
import { parseScopeName, type ScopeName } from "#kernel/scope-name.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type SeatState, UNOBSERVED_EXIT } from "./seat.types.ts";
import { liveLeaderOf } from "./seat-scope-stop.policy.ts";
import type { ScopeStopLimits } from "./seat-scope-stop.types.ts";

/** Which leader a scope's stop names: the seat's pid until its process has exited, and then the one started since. */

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

test("a stop names the leader through a kill and once stuck, and after its process exited only one started since", () => {
  const { seat, scope } = named();
  const live: SeatState = { kind: "live", seat, pid: PID, scope, spawnedAt: 0, scopeStops: LIMITS };
  const killing: SeatState = {
    kind: "killing",
    seat,
    pid: PID,
    scope,
    scopeStopAttempts: 1,
    isScopeStopConfirmed: false,
    isScopeStopOutdated: false,
    isStamped: false,
    scopeStops: LIMITS,
  };
  const exited: SeatState = {
    kind: "exitedAwaitingScope",
    seat,
    pid: undefined,
    scope,
    exit: UNOBSERVED_EXIT,
    deferredStamp: undefined,
    isKillUnconfirmed: false,
    scopeStopAttempts: 1,
    isScopeStopOutdated: false,
    scopeStops: LIMITS,
  };
  const stuck = { kind: "stuck", seat, scope, exit: UNOBSERVED_EXIT } as const;
  const stuckAfterExit = { ...stuck, pid: undefined };
  const running: readonly SeatState[] = [live, killing, { ...exited, pid: PID }, { ...stuck, pid: PID }];
  expect(running.map(liveLeaderOf)).toEqual([PID, PID, PID, PID]);
  expect([undefined, exited, stuckAfterExit].map(liveLeaderOf)).toEqual([undefined, undefined, undefined]);
});
