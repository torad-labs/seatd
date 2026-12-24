import { expect, test } from "bun:test";
import { isLookKept, LATE_MS, SETTLE_MS, type SeatMarks, type SeatMoment } from "./session-look.policy.ts";

/*
 * The name watch's lookup of one seat, as a transition table (33-session-names.md section 4): from the seat's last
 * lookup and what the daemon holds now, whether that lookup is kept or the seat is looked up again. A seat with no
 * lookup is looked up; a kept lookup stays in its state; a lookup made again moves the seat to the state the new one
 * is in, recent or settled, by how long after the seat last drew it was made.
 */

const DREW_AT = 1_000_000;
const SETTLED_AT: number = DREW_AT + SETTLE_MS;
const RECENT_AT: number = SETTLED_AT - 1;
const A_PERIOD = 2000;
/** A backward step of the clock, and a forward one past a minute. */
const STEP_BACK_MS = 3_600_000;
const STEP_ON_MS = 600_000;
const PROFILE: object = { provider: "claude" };
const RELOADED: object = { provider: "claude" };

const MARKS: SeatMarks = {
  profile: PROFILE,
  pid: 4242,
  run: 7,
  binding: undefined,
  declared: 100,
  openedAt: DREW_AT - A_PERIOD,
  lastOutputAt: DREW_AT,
};

function moment(at: number, marks: Partial<SeatMarks> = {}, folder = "seat:4242:7:false"): SeatMoment {
  return { marks: { ...MARKS, ...marks }, folder, at };
}

const settled = moment(SETTLED_AT);
const tick: number = SETTLED_AT + A_PERIOD;
const rolledBack: number = SETTLED_AT - STEP_BACK_MS;
const forward: number = SETTLED_AT + STEP_ON_MS;
const missing = { openedAt: undefined, lastOutputAt: undefined };

const decisions: readonly (readonly [string, SeatMoment | undefined, SeatMoment, boolean])[] = [
  ["no lookup", undefined, settled, false],
  ["one ms short of settling", moment(RECENT_AT), moment(RECENT_AT + A_PERIOD), false],
  ["settled", settled, moment(tick), true],
  ["one ms before expiry", settled, moment(SETTLED_AT + LATE_MS - 1), true],
  ["expiry", settled, moment(SETTLED_AT + LATE_MS), false],
  ["refreshed lookup", moment(SETTLED_AT + LATE_MS), moment(tick + LATE_MS), true],
  ["output", settled, moment(tick, { lastOutputAt: SETTLED_AT + 1 }), false],
  [
    "continuous output",
    moment(tick, { lastOutputAt: tick - 1 }),
    moment(tick + A_PERIOD, { lastOutputAt: tick + A_PERIOD - 1 }),
    false,
  ],
  ["pid", settled, moment(tick, { pid: 4343 }), false],
  ["episode", settled, moment(tick, { run: 8 }), false],
  ["screen", settled, moment(tick, { openedAt: SETTLED_AT + 1 }), false],
  ["binding", settled, moment(tick, { binding: "bound" }), false],
  ["declaration", settled, moment(tick, { declared: 101 }), false],
  ["profile reload", settled, moment(tick, { profile: RELOADED }), false],
  ["folder membership", settled, moment(tick, {}, "seat:4242:7:false other:5151:9:false"), false],
  ["no screen", moment(SETTLED_AT, missing), moment(tick, missing), false],
  ["clock back", settled, moment(rolledBack), false],
  ["future draw after rollback", moment(rolledBack), moment(rolledBack + A_PERIOD), true],
  ["expiry after rollback", moment(rolledBack), moment(rolledBack + LATE_MS), false],
  ["clock forward", settled, moment(forward), false],
  ["refresh after forward step", moment(forward), moment(forward + A_PERIOD), true],
];

test("only unchanged settled lookups younger than a minute survive; every refresh starts its own interval", () => {
  for (const [label, looked, now, kept] of decisions) {
    expect(isLookKept(looked, now), label).toBe(kept);
    expect(isLookKept(now, moment(now.at + LATE_MS, now.marks, now.folder)), `${label}: expired`).toBe(false);
  }
});
