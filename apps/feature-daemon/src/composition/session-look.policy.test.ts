import { describe, expect, test } from "bun:test";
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

interface Row {
  readonly name: string;
  readonly looked: SeatMoment | undefined;
  readonly now: SeatMoment;
  readonly isKept: boolean;
}

const ROWS: readonly Row[] = [
  { name: "no lookup yet: look", looked: undefined, now: moment(SETTLED_AT), isKept: false },
  {
    name: "recent: a lookup within the settling time after a draw is made again at the next period",
    looked: moment(RECENT_AT),
    now: moment(RECENT_AT + A_PERIOD),
    isKept: false,
  },
  {
    name: "settled: a lookup the settling time after a draw is kept at the next period",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD),
    isKept: true,
  },
  {
    name: "settled: kept until just under a minute old",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + LATE_MS - 1),
    isKept: true,
  },
  {
    name: "settled: a minute old, made again, whatever it found",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + LATE_MS),
    isKept: false,
  },
  {
    name: "settled long ago: the lookup a minute after the last is kept for another minute",
    looked: moment(SETTLED_AT + LATE_MS),
    now: moment(SETTLED_AT + LATE_MS + A_PERIOD),
    isKept: true,
  },
  {
    name: "the program drew: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { lastOutputAt: SETTLED_AT + 1 }),
    isKept: false,
  },
  {
    name: "a program that draws every period is looked up every period",
    looked: moment(SETTLED_AT + A_PERIOD, { lastOutputAt: SETTLED_AT + A_PERIOD - 1 }),
    now: moment(SETTLED_AT + 2 * A_PERIOD, { lastOutputAt: SETTLED_AT + 2 * A_PERIOD - 1 }),
    isKept: false,
  },
  {
    name: "a new process: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { pid: 4343 }),
    isKept: false,
  },
  {
    name: "a new episode: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { run: 8 }),
    isKept: false,
  },
  {
    name: "a new screen: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { openedAt: SETTLED_AT + 1 }),
    isKept: false,
  },
  {
    name: "a binding made, cleared, or its file replaced: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { binding: "bound" }),
    isKept: false,
  },
  {
    name: "the seat's declaration changed: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { declared: 101 }),
    isKept: false,
  },
  {
    name: "the profiles were reloaded: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, { profile: RELOADED }),
    isKept: false,
  },
  {
    name: "a seat in its folder started, ended or had its session recorded: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + A_PERIOD, {}, "seat:4242:7:false other:5151:9:false"),
    isKept: false,
  },
  {
    name: "no screen: looked up every period",
    looked: moment(SETTLED_AT, { openedAt: undefined, lastOutputAt: undefined }),
    now: moment(SETTLED_AT + A_PERIOD, { openedAt: undefined, lastOutputAt: undefined }),
    isKept: false,
  },
  {
    name: "the clock stepped back: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT - STEP_BACK_MS),
    isKept: false,
  },
  {
    name: "after a step back, a draw the clock puts in the future counts as settled",
    looked: moment(SETTLED_AT - STEP_BACK_MS),
    now: moment(SETTLED_AT - STEP_BACK_MS + A_PERIOD),
    isKept: true,
  },
  {
    name: "after a step back, a minute on: look",
    looked: moment(SETTLED_AT - STEP_BACK_MS),
    now: moment(SETTLED_AT - STEP_BACK_MS + LATE_MS),
    isKept: false,
  },
  {
    name: "the clock stepped forward past a minute: look",
    looked: moment(SETTLED_AT),
    now: moment(SETTLED_AT + STEP_ON_MS),
    isKept: false,
  },
  {
    name: "after a step forward, the new lookup is kept",
    looked: moment(SETTLED_AT + STEP_ON_MS),
    now: moment(SETTLED_AT + STEP_ON_MS + A_PERIOD),
    isKept: true,
  },
];

describe("whether the name watch keeps a seat's last session lookup", () => {
  for (const row of ROWS) {
    test(`${row.name}`, () => {
      expect(isLookKept(row.looked, row.now)).toBe(row.isKept);
    });
  }
});
