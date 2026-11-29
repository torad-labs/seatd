import { describe, expect, test } from "bun:test";
import { type Draws, drawsFrom } from "#kernel/_generated-inputs.ts";
import { parseTimespanUsec } from "./systemd-timespan.ts";

/*
 * `systemctl show` writes a slice's CPU quota as a timespan, `CPUQuotaPerSecUSec=1min 1.500000s`, which a group's
 * status reads back as microseconds. Whatever span systemd writes, the reading is the span it was given.
 */

const USEC_PER_MSEC = 1000;
const USEC_PER_SEC = 1_000_000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const DAYS_PER_WEEK = 7;
const SECONDS_PER_MONTH = 2_629_800;
const SECONDS_PER_YEAR = 31_557_600;
const USEC_PER_MINUTE: number = SECONDS_PER_MINUTE * USEC_PER_SEC;
const USEC_PER_HOUR: number = MINUTES_PER_HOUR * USEC_PER_MINUTE;
const USEC_PER_DAY: number = HOURS_PER_DAY * USEC_PER_HOUR;
const USEC_PER_WEEK: number = DAYS_PER_WEEK * USEC_PER_DAY;
const USEC_PER_MONTH: number = SECONDS_PER_MONTH * USEC_PER_SEC;
const USEC_PER_YEAR: number = SECONDS_PER_YEAR * USEC_PER_SEC;
const SPANS = 20_000;
const SPANS_SEED = 6;
/** At most this many whole units of the size a span draws, so every unit's count shows more than once. */
const MOST_WHOLE_UNITS = 3;

const UNITS: readonly (readonly [suffix: string, usec: number])[] = [
  ["y", USEC_PER_YEAR],
  ["month", USEC_PER_MONTH],
  ["w", USEC_PER_WEEK],
  ["d", USEC_PER_DAY],
  ["h", USEC_PER_HOUR],
  ["min", USEC_PER_MINUTE],
  ["s", USEC_PER_SEC],
  ["ms", USEC_PER_MSEC],
  ["us", 1],
];

/** One unit's part of a span, and what is left of the span after it. */
function partOf(left: number, unit: readonly [suffix: string, usec: number]): { part: string; left: number } {
  const [suffix, usec] = unit;
  if (left < usec) {
    return { part: "", left };
  }
  const whole = Math.floor(left / usec);
  const rest = left % usec;
  const places = Math.round(Math.log10(usec));
  if (left < USEC_PER_MINUTE && rest > 0 && places > 0) {
    return { part: `${whole}.${String(rest).padStart(places, "0")}${suffix}`, left: 0 };
  }
  return { part: `${whole}${suffix}`, left: rest };
}

/**
 * systemd's `format_timespan` at the accuracy `systemctl show` asks for, one microsecond: each unit from the largest
 * down, and below a minute the rest as a decimal of the largest unit that fits, with as many digits as the unit has
 * microseconds' places.
 */
function systemdTimespan(usec: number): string {
  if (usec === 0) {
    return "0";
  }
  const parts: string[] = [];
  let left = usec;
  for (const unit of UNITS) {
    const next = partOf(left, unit);
    if (next.part !== "") {
      parts.push(next.part);
    }
    ({ left } = next);
  }
  return parts.join(" ");
}

/** A span of a few units of a drawn size, plus any smaller remainder, so every unit and every decimal shows up. */
function drawnSpan(draws: Draws): number {
  const [, scale] = draws.pick(UNITS);
  const remainder = draws.pick([0, draws.between(0, USEC_PER_SEC - 1)]);
  return draws.between(0, MOST_WHOLE_UNITS) * scale + draws.between(0, scale - 1) + remainder;
}

describe("a systemd timespan", () => {
  test("reads the spans systemd wrote for the quotas probed on this host", () => {
    expect(parseTimespanUsec("10ms")).toEqual({ ok: true, value: 10_000 });
    expect(parseTimespanUsec("500ms")).toEqual({ ok: true, value: 500_000 });
    expect(parseTimespanUsec("1s")).toEqual({ ok: true, value: 1_000_000 });
    expect(parseTimespanUsec("1.010000s")).toEqual({ ok: true, value: 1_010_000 });
    expect(parseTimespanUsec("4s")).toEqual({ ok: true, value: 4_000_000 });
    expect(parseTimespanUsec("1min")).toEqual({ ok: true, value: 60_000_000 });
    expect(parseTimespanUsec("1min 1.500000s")).toEqual({ ok: true, value: 61_500_000 });
    expect(parseTimespanUsec("16min 40s")).toEqual({ ok: true, value: 1_000_000_000 });
    expect(parseTimespanUsec("0")).toEqual({ ok: true, value: 0 });
  });

  test("is read back as the span systemd was given, whatever the span", () => {
    const draws = drawsFrom(SPANS_SEED);
    for (const usec of Array.from({ length: SPANS }, () => drawnSpan(draws))) {
      expect({ usec, read: parseTimespanUsec(systemdTimespan(usec)) }).toEqual({
        usec,
        read: { ok: true, value: usec },
      });
    }
  });

  test("is refused when it is not one, naming what it got", () => {
    for (const written of ["", "infinity", "4", "4 s", "4sec", "1.5", "-1s", "1..5s", "1min 4x"]) {
      expect(parseTimespanUsec(written)).toEqual({
        ok: false,
        error: expect.stringContaining(`'${written}'`),
      });
    }
  });
});
