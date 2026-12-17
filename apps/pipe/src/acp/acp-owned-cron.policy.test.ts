import { describe, expect, test } from "bun:test";
import { nextOwnedCronAt, type OwnedCron, parseOwnedCron } from "./acp-owned-cron.policy.ts";

/*
 * Instants are written as ISO date-times. One without an offset ("2026-12-02T12:00") is local wall-clock time in
 * the zone the case names; one ending in Z is an absolute instant. Results are compared as ISO text, so a failure
 * reads as dates.
 */

type Case = readonly [zone: string, expression: string, after: string, expected: readonly string[]];

const SYSTEM_ZONE: string = Intl.DateTimeFormat().resolvedOptions().timeZone;
const CHICAGO = "America/Chicago";
const KOLKATA = "Asia/Kolkata";
const LORD_HOWE = "Australia/Lord_Howe";
const BEYOND_DATE_RANGE = 8.64e15;
const SLOW_MS = 1000;
const FIFTEEN = 15;

/** Runs `check` with the process local zone set to `zone`, then puts the zone back. The check is synchronous. */
function inZone<Result>(zone: string, check: () => Result): Result {
  Bun.env.TZ = zone;
  try {
    return check();
  } finally {
    Bun.env.TZ = SYSTEM_ZONE;
  }
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

function mustParse(expression: string): OwnedCron {
  const cron = parseOwnedCron(expression);
  if (cron === undefined) {
    throw new Error(`expected "${expression}" to parse`);
  }
  return cron;
}

/** Up to `count` triggers found one after another from `after`, as ISO text; "undefined" ends the run. */
function run(zone: string, expression: string, after: string, count: number): string[] {
  return inZone(zone, () => {
    const cron = mustParse(expression);
    const found: string[] = [];
    let cursor = Date.parse(after);
    while (found.length < count) {
      const next = nextOwnedCronAt(cron, cursor);
      if (next === undefined) {
        found.push("undefined");
        break;
      }
      found.push(isoOf(next));
      cursor = next;
    }
    return found;
  });
}

function triggers(
  zone: string,
  expression: string,
  after: string,
  expected: readonly string[],
): { found: string[]; wanted: string[] } {
  return {
    found: run(zone, expression, after, expected.length),
    wanted: inZone(zone, () => expected.map((text) => isoOf(Date.parse(text)))),
  };
}

// Each spelling parses and fires as its fields say; "* * * * *", "0 9 * * 1-5", "0 0 29 2 *" and "0 0 30 2 1" are
// pinned by the trigger cases below. 2026-01-01 is a Thursday; 2026-06-28 and 2026-12-27 are Sundays.
const LISTS_AND_STEPS = "0,15,30,45 8-18/2 1,15,28-31 1-6,9 0,3,7";
const SPELLINGS: readonly Case[] = [
  // Star steps in every field: a starred day of month and week stay wild and AND, so Jan 2 and 3 are skipped.
  [CHICAGO, "*/5 */2 */3 */4 */2", "2026-01-01T22:55", ["2026-01-04T00:00", "2026-01-04T00:05"]],
  // Lists, ranges and steps, month days and weekdays joined by OR (the 29th by its day), months 1-6 and 9 only.
  [CHICAGO, LISTS_AND_STEPS, "2026-06-28T18:30", ["2026-06-28T18:45", "2026-06-29T08:00"]],
  [CHICAGO, LISTS_AND_STEPS, "2026-06-30T18:45", ["2026-09-01T08:00"]],
  // The top of every field with Sunday as 7: any December Sunday or the 31st.
  [CHICAGO, "59 23 31 12 7", "2026-12-27T12:00", ["2026-12-27T23:59", "2026-12-31T23:59"]],
  // Leading zeros: a leap day only in a leap year, and January 1 or a January Sunday written 00.
  [CHICAGO, "00 00 29 02 *", "2026-12-02T12:00", ["2028-02-29T00:00", "2032-02-29T00:00"]],
  [CHICAGO, "05 09 01 01 00", "2026-12-02T12:00", ["2027-01-01T09:05", "2027-01-03T09:05"]],
  // Blanks around the fields, tabs between them, and a newline after the last.
  [CHICAGO, "  0\t 9   * * *  ", "2026-12-02T09:00", ["2026-12-03T09:00", "2026-12-04T09:00"]],
  [CHICAGO, "0 0 * * *\n", "2026-12-02T00:00", ["2026-12-03T00:00", "2026-12-04T00:00"]],
];

describe("parseOwnedCron accepts standard five-field numeric cron", () => {
  test.each(SPELLINGS)("%s | %j | after %s", (zone, expression, after, expected) => {
    const { found, wanted } = triggers(zone, expression, after, expected);
    expect(found).toEqual(wanted);
  });

  test("returns plain readable data, Sunday folded to 0", () => {
    expect(mustParse("0,1 1 1,2 2 7,0")).toEqual({
      minutes: [0, 1],
      hours: [1],
      daysOfMonth: [1, 2],
      months: [2],
      daysOfWeek: [0],
      isDayOfMonthWild: false,
      isDayOfWeekWild: false,
    });
  });

  test("a field beginning with a star is wild, so a starred step stays wild as in Vixie cron", () => {
    expect(mustParse("* * * * *")).toMatchObject({ isDayOfMonthWild: true, isDayOfWeekWild: true });
    expect(mustParse("* * */2 * 1")).toMatchObject({ isDayOfMonthWild: true, isDayOfWeekWild: false });
    expect(mustParse("* * 1-31 * *")).toMatchObject({ isDayOfMonthWild: false });
  });
});

describe("parseOwnedCron rejects everything else", () => {
  test.each([
    ...["", "   ", "* * * *", "* * * * * *", "* * * * * 2026", "0 0 * *\n*"],
    ...["60 * * * *", "* 24 * * *", "* * 0 * *", "* * 32 * *", "* * * 0 *", "* * * 13 *", "* * * * 8"],
    ...["-1 * * * *", "*/0 * * * *", "*/61 * * * *", "*/9 * * * */9", "0-60 * * * *", "5-1 * * * *"],
    ...["1,,2 * * * *", "1, * * * *", ",1 * * * *", "1.5 * * * *", "1e1 * * * *", "+1 * * * *"],
    ...["123 * * * *", "1-5-7 * * * *", "*/5/2 * * * *", "**/5 * * * *", "5/10 * * * *", "1,5/10 * * * *"],
    ...["0-30/ * * * *", "@daily", "@reboot", "? * * * *", "L * * * *", "* * L * *", "* * 15W * *"],
    ...["* * * * 1#2", "* * * * 5L", "* * * JAN *", "* * * * MON", "* * * * MON-FRI"],
    ...["0 0 * * * # note", "0 0 30 2 *", "0 0 31 2 *", "0 0 31 4,6,9,11 *", "0 0 31 4 *"],
  ])("rejects %j", (expression) => {
    expect(parseOwnedCron(expression)).toBeUndefined();
  });
});

describe("nextOwnedCronAt: the next whole minute strictly after the instant", () => {
  const cases: readonly Case[] = [
    [CHICAGO, "* * * * *", "2026-12-02T12:00:30", ["2026-12-02T12:01"]],
    [CHICAGO, "* * * * *", "2026-12-02T12:01", ["2026-12-02T12:02"]],
    [CHICAGO, "* * * * *", "2026-12-02T12:00:59.999", ["2026-12-02T12:01"]],
    [CHICAGO, "30 9 * * *", "2026-12-02T09:29:59.999", ["2026-12-02T09:30"]],
    [CHICAGO, "30 9 * * *", "2026-12-02T09:30", ["2026-12-03T09:30"]],
    [CHICAGO, "30 9 * * *", "2026-12-02T09:30:00.001", ["2026-12-03T09:30"]],
    [
      CHICAGO,
      "0,30 9-10 * * *",
      "2026-12-02T08:00",
      ["2026-12-02T09:00", "2026-12-02T09:30", "2026-12-02T10:00"],
    ],
    [CHICAGO, "0,30 9-10 * * *", "2026-12-02T10:30", ["2026-12-03T09:00", "2026-12-03T09:30"]],
    [
      CHICAGO,
      "10-40/15 22 * * *",
      "2026-12-02T12:00",
      ["2026-12-02T22:10", "2026-12-02T22:25", "2026-12-02T22:40"],
    ],
    [
      CHICAGO,
      "*/20 */8 * * *",
      "2026-12-02T07:59",
      ["2026-12-02T08:00", "2026-12-02T08:20", "2026-12-02T08:40"],
    ],
    [CHICAGO, "*/20 */8 * * *", "2026-12-02T08:40", ["2026-12-02T16:00", "2026-12-02T16:20"]],
    [CHICAGO, "0 0 1 1 *", "2026-12-02T12:00", ["2027-01-01T00:00"]],
    [CHICAGO, "59 23 31 * *", "2026-04-30T12:00", ["2026-05-31T23:59"]],
    [CHICAGO, "0 12 15 6,12 *", "2026-12-15T12:00", ["2027-06-15T12:00"]],
    [CHICAGO, "0 0 31 * *", "2026-01-31T01:00", ["2026-03-31T00:00", "2026-05-31T00:00", "2026-07-31T00:00"]],
    [CHICAGO, "0 0 29 2 *", "2026-03-01T00:00", ["2028-02-29T00:00", "2032-02-29T00:00"]],
    [CHICAGO, "0 0 29 2 *", "2096-03-01T00:00", ["2104-02-29T00:00"]],
    ["UTC", "0 0 1 1 *", "1969-06-01T00:00", ["1970-01-01T00:00"]],
  ];

  test.each(cases)("%s | %s | after %s", (zone, expression, after, expected) => {
    const { found, wanted } = triggers(zone, expression, after, expected);
    expect(found).toEqual(wanted);
  });
});

describe("nextOwnedCronAt: days of the week and of the month (2026-12-02 is a Wednesday)", () => {
  const cases: readonly Case[] = [
    [CHICAGO, "0 9 * * 1-5", "2026-12-04T10:00", ["2026-12-07T09:00", "2026-12-08T09:00"]],
    [
      CHICAGO,
      "0 0 * * 5-7",
      "2026-12-02T12:00",
      ["2026-12-04T00:00", "2026-12-05T00:00", "2026-12-06T00:00"],
    ],
    [CHICAGO, "0 0 * * 7", "2026-12-02T12:00", ["2026-12-06T00:00", "2026-12-13T00:00"]],
    [CHICAGO, "0 0 * * 0,7", "2026-12-02T12:00", ["2026-12-06T00:00", "2026-12-13T00:00"]],
    // Both restricted: the 13th of the month OR any Friday.
    [CHICAGO, "0 0 13 * 5", "2026-12-02T12:00", ["2026-12-04T00:00", "2026-12-11T00:00", "2026-12-13T00:00"]],
    // A range of days of month is restricted though it covers every day, so any Monday matches too.
    [CHICAGO, "0 0 1-31 * 1", "2026-12-02T12:00", ["2026-12-03T00:00", "2026-12-04T00:00"]],
    // A field beginning with a star leaves the other to AND.
    [CHICAGO, "0 0 13 * *", "2026-12-02T12:00", ["2026-12-13T00:00", "2027-01-13T00:00"]],
    // Odd days of the month AND Friday: Dec 4 is a Friday on an even day, Dec 11 on an odd one.
    [CHICAGO, "0 0 */2 * 5", "2026-12-02T12:00", ["2026-12-11T00:00", "2026-12-25T00:00"]],
    [CHICAGO, "0 0 * * 5", "2026-12-02T12:00", ["2026-12-04T00:00", "2026-12-11T00:00"]],
    // OR with a month still honors the month: Feb 29, or any Monday of February.
    [CHICAGO, "0 0 29 2 1", "2026-12-02T00:00", ["2027-02-01T00:00", "2027-02-08T00:00"]],
    [CHICAGO, "0 0 30 2 1", "2027-02-22T00:00", ["2028-02-07T00:00"]],
  ];

  test.each(cases)("%s | %s | after %s", (zone, expression, after, expected) => {
    const { found, wanted } = triggers(zone, expression, after, expected);
    expect(found).toEqual(wanted);
  });
});

describe("nextOwnedCronAt in the process's local zone, read at each call", () => {
  // America/Chicago: 2026-03-08 02:00 CST jumps to 03:00 CDT (08:00Z); 2026-11-01 02:00 CDT falls back to 01:00 CST (07:00Z).
  // Lord Howe: 2026-10-04 02:00 jumps to 02:30, half an hour.
  const cases: readonly Case[] = [
    [CHICAGO, "0 9 * * *", "2026-12-02T00:00Z", ["2026-12-02T15:00Z"]],
    [KOLKATA, "0 9 * * *", "2026-12-02T00:00Z", ["2026-12-02T03:30Z"]],
    // Spring forward: a wall time in the gap fires once, when the clock jumps, not never.
    [
      CHICAGO,
      "30 2 * * *",
      "2026-03-07T12:00Z",
      ["2026-03-08T08:00Z", "2026-03-09T07:30Z", "2026-03-10T07:30Z"],
    ],
    [CHICAGO, "0 3 * * *", "2026-03-07T12:00Z", ["2026-03-08T08:00Z", "2026-03-09T08:00Z"]],
    [
      CHICAGO,
      "*/30 * * * *",
      "2026-03-08T07:30Z",
      ["2026-03-08T08:00Z", "2026-03-08T08:30Z", "2026-03-08T09:00Z"],
    ],
    [CHICAGO, "15,45 2 * * *", "2026-03-08T06:00Z", ["2026-03-08T08:00Z", "2026-03-09T07:15Z"]],
    [LORD_HOWE, "10 2 * * *", "2026-10-03T12:00Z", ["2026-10-03T15:30Z", "2026-10-04T15:10Z"]],
    // Fall back: a wall time that happens twice fires once, at its first occurrence.
    [
      CHICAGO,
      "30 1 * * *",
      "2026-10-31T12:00Z",
      ["2026-11-01T06:30Z", "2026-11-02T07:30Z", "2026-11-03T07:30Z"],
    ],
    // Asked from inside the repeated hour (07:10Z is 01:10 CST), a job already fired in it does not fire again.
    [CHICAGO, "30 1 * * *", "2026-11-01T07:10Z", ["2026-11-02T07:30Z"]],
    [CHICAGO, "0 2 * * *", "2026-11-01T07:10Z", ["2026-11-01T08:00Z"]],
  ];

  test.each(cases)("%s | %s | after %s", (zone, expression, after, expected) => {
    const { found, wanted } = triggers(zone, expression, after, expected);
    expect(found).toEqual(wanted);
  });
});

describe("nextOwnedCronAt edge behavior", () => {
  test("a parsed cron holds no zone: one cron gives different instants as the process zone changes", () => {
    const cron = mustParse("0 9 * * *");
    const after = Date.parse("2026-12-02T00:00Z");
    const inChicago = inZone(CHICAGO, () => nextOwnedCronAt(cron, after));
    const inKolkata = inZone(KOLKATA, () => nextOwnedCronAt(cron, after));
    expect(inChicago).not.toBe(inKolkata);
  });

  test("the day the clock jumps forward still gives a strictly increasing run of distinct triggers", () => {
    const found = run(CHICAGO, "*/15 1-4 8 3 *", "2026-03-08T05:00Z", FIFTEEN);
    expect(found).toEqual([...found].sort());
    expect(new Set(found).size).toBe(FIFTEEN);
  });

  test("says undefined for an instant that is not a time", () => {
    const cron = mustParse("* * * * *");
    const results = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, BEYOND_DATE_RANGE].map(
      (badInstant) => nextOwnedCronAt(cron, badInstant),
    );
    expect(results).toEqual([undefined, undefined, undefined, undefined]);
  });

  test("is the same for the same input and leaves the OwnedCron untouched", () => {
    inZone(CHICAGO, () => {
      const cron = mustParse("*/10 9 * * 1");
      const before = JSON.stringify(cron);
      const after = Date.parse("2026-12-02T12:00");
      expect(nextOwnedCronAt(cron, after)).toBe(nextOwnedCronAt(cron, after));
      expect(JSON.stringify(cron)).toBe(before);
    });
  });

  test("the longest search, across a skipped century leap, stays quick", () => {
    const started = performance.now();
    const { found, wanted } = triggers(CHICAGO, "0 0 29 2 *", "2096-03-01T00:00", ["2104-02-29T00:00"]);
    expect(found).toEqual(wanted);
    expect(performance.now() - started).toBeLessThan(SLOW_MS);
  });
});
