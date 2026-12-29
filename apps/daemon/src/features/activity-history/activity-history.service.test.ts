import { describe, expect, test } from "bun:test";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { ActivityState } from "#kernel/activity-record.ts";
import { ok } from "#kernel/result.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { type ActivityHistoryService, createActivityHistoryService } from "./activity-history.service.ts";
import { historyVerbs } from "./activity-history-verbs.handler.ts";
import { createActivityRecorder } from "./activity-recorder.service.ts";

/** The connection every call here comes on, which the test never drops. */
const KEPT_CONNECTION: AbortSignal = new AbortController().signal;

/*
 * `activityHistory` as a caller sees it, and the sweep that keeps the record: the readings edge stands in for
 * status, noting each seat's state now as status notes every reading it makes, and the seats edge for the daemon's
 * list. Which seats a call names, and the refusal of a name no seat has, are the root's bridge's, read through the
 * server's test world (dispatch-readings.service.test.ts).
 */

const HOST = { kind: "host" } as const;
/** Times on the manual clock, in epoch milliseconds and as offsets from its start. */
const TIMES = { start: 1_800_000_000_000, sweep: 5000, minute: 60_000, aSecond: 1000 } as const;
const MINUTES = { later: 10, asked: 5 } as const;
const MAX_ENTRIES = 100;

function seatNamed(raw: string): SeatName {
  const seat = parseSeatName(raw);
  if (!seat.ok) {
    throw new Error(`${raw} is not a seat name`);
  }
  return seat.value;
}

/** The history over a few seats, the state each is in, and the public history they expose. */
interface HistoryWorld {
  readonly clock: ManualClock;
  readonly states: Map<SeatName, ActivityState>;
  readonly history: ActivityHistoryService;
  /** A reading status makes of the seat for any caller, as list or status does. */
  read(seat: SeatName): Promise<void>;
  call(args: object): Promise<unknown>;
}

function worldOf(names: readonly string[]): HistoryWorld {
  const clock = createManualClock(TIMES.start);
  const recorder = createActivityRecorder({ maxEntries: MAX_ENTRIES });
  const states = new Map<SeatName, ActivityState>(names.map((name) => [seatNamed(name), "working"]));
  const read = (seat: SeatName): Promise<void> => {
    recorder.noted(seat, { state: states.get(seat) ?? "unknown", at: clock.now() });
    return Promise.resolve();
  };
  const list = (): { seat: SeatName }[] => [...states.keys()].map((seat) => ({ seat }));
  const history = createActivityHistoryService({
    recorder,
    seats: {
      list,
      named: (asked: readonly string[] | undefined) =>
        ok(list().filter((row) => asked?.includes(row.seat) ?? true)),
    },
    readings: { read },
    clock,
    sweepIntervalMs: TIMES.sweep,
  });
  const verbs = historyVerbs({ activityHistory: history });
  return {
    clock,
    states,
    history,
    read,
    call: (args: object): Promise<unknown> =>
      verbs.activityHistory.run({ connectionLost: KEPT_CONNECTION, principal: HOST, args }),
  };
}

describe("activityHistory", () => {
  test("answers every listed seat, a seat no reading reached read first, its record beginning now", async () => {
    const world = worldOf(["alpha", "beta"]);
    const begun = { since: TIMES.start, held: null, changes: [{ state: "working", at: TIMES.start }] };
    expect(await world.call({})).toEqual({
      kind: "reply",
      result: {
        seats: [
          { seat: "alpha", ...begun },
          { seat: "beta", ...begun },
        ],
      },
    });
  });

  test("over the last minutes asked, answers their changes and holds the one in force when they began", async () => {
    const world = worldOf(["alpha"]);
    await world.history.sweep();
    world.clock.advance(MINUTES.later * TIMES.minute);
    world.states.set(seatNamed("alpha"), "idle");
    await world.history.sweep();
    expect(await world.call({ seat: "alpha", sinceMinutes: MINUTES.asked })).toEqual({
      kind: "reply",
      result: {
        seats: [
          {
            seat: "alpha",
            since: TIMES.start,
            held: { state: "working", at: TIMES.start },
            changes: [{ state: "idle", at: TIMES.start + MINUTES.later * TIMES.minute }],
          },
        ],
      },
    });
  });
});

describe("the sweep", () => {
  test("the sweep exposes new activity at the freshness boundary, not for the seat read more recently", async () => {
    const world = worldOf(["alpha", "beta"]);
    await world.history.sweep();
    world.clock.advance(TIMES.aSecond);
    await world.read(seatNamed("alpha"));
    world.states.set(seatNamed("alpha"), "idle");
    world.states.set(seatNamed("beta"), "idle");
    const boundary = TIMES.sweep / 2;
    world.clock.advance(boundary - TIMES.aSecond);
    await world.history.sweep();
    const initial = { state: "working", at: TIMES.start };
    const changed = { state: "idle", at: TIMES.start + boundary };
    expect(await world.call({})).toMatchObject({
      result: {
        seats: [
          { seat: "alpha", changes: [initial] },
          { seat: "beta", changes: [initial, changed] },
        ],
      },
    });
    world.clock.advance(TIMES.aSecond);
    await world.history.sweep();
    expect(await world.call({ seat: "alpha" })).toMatchObject({
      result: { seats: [{ changes: [initial, { ...changed, at: changed.at + TIMES.aSecond }] }] },
    });
  });

  test("forgets the record of a seat the daemon no longer lists, so one started again begins anew", async () => {
    const world = worldOf(["alpha", "beta"]);
    await world.history.sweep();
    world.states.delete(seatNamed("beta"));
    await world.history.sweep();
    world.states.set(seatNamed("beta"), "idle");
    world.clock.advance(TIMES.aSecond);
    expect(await world.call({ seat: "beta" })).toMatchObject({
      result: { seats: [{ since: TIMES.start + TIMES.aSecond, changes: [{ state: "idle" }] }] },
    });
  });
});
