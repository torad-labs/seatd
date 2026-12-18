import { expect, test } from "bun:test";
import { MIN_REFRESH_MS, paceOf } from "./fleet-watch-pace.policy.ts";

/** How long `seatd fleet watch --follow` waits between its tries, with a connection and without one. */

const FAST_READ_MS = 3;
const SLOW_READ_MS = 400;
const KEPT_RECONNECT_MS = 1000;
/** Whatever a watch holds while it is connected: only whether it holds one matters. */
const CONNECTION = {};
/** The waits of seven tries with no connection: the first wait, doubled each time, to a cap of 4 s. */
const FIRST_MS = 250;
const SECOND_MS = 500;
const THIRD_MS = 1000;
const FOURTH_MS = 2000;
const CAP_MS = 4000;
const WAITS_MS: readonly number[] = [FIRST_MS, SECOND_MS, THIRD_MS, FOURTH_MS, CAP_MS, CAP_MS, CAP_MS];

test("with a connection the wait is what is left of the refresh interval after the read, and none when the read took longer", () => {
  const quick = paceOf({ connection: CONNECTION, elapsedMs: FAST_READ_MS, reconnectMs: MIN_REFRESH_MS });
  const slow = paceOf({ connection: CONNECTION, elapsedMs: SLOW_READ_MS, reconnectMs: MIN_REFRESH_MS });

  expect(quick.waitMs).toBe(MIN_REFRESH_MS - FAST_READ_MS);
  expect(slow.waitMs).toBe(0);
});

test("with a connection the reconnect wait is left as it was", () => {
  const pace = paceOf({ connection: CONNECTION, elapsedMs: FAST_READ_MS, reconnectMs: KEPT_RECONNECT_MS });

  expect(pace).toEqual({ waitMs: MIN_REFRESH_MS - FAST_READ_MS, reconnectMs: KEPT_RECONNECT_MS });
});

test("without a connection the waits are 250 ms, then twice as long each time, never over 4 s, however fast each try failed", () => {
  let reconnectMs = MIN_REFRESH_MS;
  const waits = WAITS_MS.map((): number => {
    const pace = paceOf({ connection: undefined, elapsedMs: FAST_READ_MS, reconnectMs });
    ({ reconnectMs } = pace);
    return pace.waitMs;
  });

  expect(waits).toEqual([...WAITS_MS]);
});
