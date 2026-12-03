/*
 * Pure timing policy for a recurring job that Seatd owns: from a five-field cron expression, the next local
 * wall-clock trigger after an instant. It needs no model, no timer and no process; the caller owns the timer.
 *
 * Supported syntax, five fields separated by spaces or tabs (leading and trailing whitespace is ignored):
 *
 *   minute 0-59 | hour 0-23 | day of month 1-31 | month 1-12 | day of week 0-7 (0 and 7 are Sunday)
 *
 * Each field is a comma list of items. An item is `*`, a number, or a range `a-b` (a <= b). A star or a range may
 * end in a step, `/n`, with n from 1 up to the number of values the field has (60, 24, 31, 12, 8). A step on a
 * bare number (`5/10`) is rejected. Numbers are one or two digits. Everything else is rejected: names (JAN, MON),
 * macros (@daily), `?`, `L`, `W`, `#`, wrapped ranges (22-2), seconds or year fields, comments, and an expression
 * that can never fire (such as day 30 of February alone).
 *
 * Day of month and day of week follow Vixie cron: when both fields are restricted (neither begins with `*`) a day
 * matches if EITHER matches; when either begins with `*` (a starred step counts as a star), BOTH must match.
 *
 * Time is the process's local zone, read at each call. Triggers fall on whole minutes. A wall time that does not
 * exist because the clock jumps forward fires once, at the instant the clock jumps. A wall time that happens twice
 * because the clock falls back fires once, at its first occurrence: the repeated hour is not replayed.
 */

interface FieldRange {
  readonly min: number;
  readonly max: number;
}

interface ItemBounds {
  readonly first: number;
  readonly last: number;
  /** A step may follow: the item is a star or a range, not a bare number. */
  readonly canStep: boolean;
}

interface CalendarDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

interface WallTime extends CalendarDay {
  readonly hour: number;
  readonly minute: number;
}

const FIELD_COUNT = 5;
const MINUTES: FieldRange = { min: 0, max: 59 };
const HOURS: FieldRange = { min: 0, max: 23 };
const DAYS_OF_MONTH: FieldRange = { min: 1, max: 31 };
const MONTHS: FieldRange = { min: 1, max: 12 };
const DAYS_OF_WEEK: FieldRange = { min: 0, max: 7 };
const SUNDAY_ALIAS = 7;
const SUNDAY = 0;
const LEAP_PROBE_YEAR = 2000;
/** Feb 29 falls on all seven weekdays within 24 years, so 40 years proves a never-firing expression never fires. */
const PROBE_YEARS = 40;
/** The longest wait between two Feb 29 of one weekday is 40 years; a margin covers the rest. */
const SEARCH_YEARS = 60;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DECIMAL = 10;
const CALENDAR_BASE = 100;

const FIELD_SEPARATOR = /[ \t]+/u;
const ITEM = /^(?:(?<star>\*)|(?<from>\d{1,2})(?:-(?<to>\d{1,2}))?)(?:\/(?<step>\d{1,2}))?$/u;

function integerOf(text: string): number {
  return Number.parseInt(text, DECIMAL);
}

function boundsOfItem(groups: Record<string, string | undefined>, range: FieldRange): ItemBounds {
  const { star, from, to } = groups;
  if (star !== undefined || from === undefined) {
    return { first: range.min, last: range.max, canStep: true };
  }
  return { first: integerOf(from), last: integerOf(to ?? from), canStep: to !== undefined };
}

function valuesOfItem(piece: string, range: FieldRange): number[] | undefined {
  const groups = ITEM.exec(piece)?.groups;
  if (groups === undefined) {
    return undefined;
  }
  const { first, last, canStep } = boundsOfItem(groups, range);
  const { step: stepText } = groups;
  if (stepText !== undefined && !canStep) {
    return undefined;
  }
  const step = integerOf(stepText ?? "1");
  const isInside = first >= range.min && last <= range.max && first <= last;
  if (!isInside || step < 1 || step > range.max - range.min + 1) {
    return undefined;
  }
  const values: number[] = [];
  for (let value = first; value <= last; value += step) {
    values.push(value);
  }
  return values;
}

function valuesOfField(field: string, range: FieldRange): number[] | undefined {
  const values = new Set<number>();
  for (const piece of field.split(",")) {
    const pieceValues = valuesOfItem(piece, range);
    if (pieceValues === undefined) {
      return undefined;
    }
    for (const value of pieceValues) {
      values.add(value);
    }
  }
  return [...values].sort((left, right) => left - right);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOf(date: CalendarDay): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

function isDayWanted(cron: OwnedCron, date: CalendarDay): boolean {
  const isDayOfMonthMatch = cron.daysOfMonth.includes(date.day);
  const isDayOfWeekMatch = cron.daysOfWeek.includes(weekdayOf(date));
  if (cron.isDayOfMonthWild || cron.isDayOfWeekWild) {
    return isDayOfMonthMatch && isDayOfWeekMatch;
  }
  return isDayOfMonthMatch || isDayOfWeekMatch;
}

/** Calendar days whose date the cron wants, in order, from `fromYear` for `years` years. */
function* wantedDays(cron: OwnedCron, fromYear: number, years: number): Generator<CalendarDay> {
  for (let year = fromYear; year < fromYear + years; year += 1) {
    for (const month of cron.months) {
      for (let day = 1; day <= daysInMonth(year, month); day += 1) {
        if (isDayWanted(cron, { year, month, day })) {
          yield { year, month, day };
        }
      }
    }
  }
}

function dayKeyOf(date: CalendarDay): number {
  return (date.year * CALENDAR_BASE + date.month) * CALENDAR_BASE + date.day;
}

function offsetMsAt(instantMs: number): number {
  return -new Date(instantMs).getTimezoneOffset() * MINUTE_MS;
}

/**
 * The instant the clock jumps over a wall time that does not exist. `shiftedMs` is the instant the engine gives
 * that wall time by reading it with the pre-jump offset: at or after the jump, and within a day of it. The jump is
 * the first millisecond whose offset differs from the offset a day earlier.
 */
function jumpInstantBefore(shiftedMs: number): number {
  let known = shiftedMs - DAY_MS;
  const offsetBefore = offsetMsAt(known);
  let changed = shiftedMs;
  while (changed - known > 1) {
    const middle = known + Math.floor((changed - known) / 2);
    if (offsetMsAt(middle) === offsetBefore) {
      known = middle;
    } else {
      changed = middle;
    }
  }
  return changed;
}

/** The instant a local wall time happens (first occurrence), or the jump instant when the clock skips it. */
function instantOfWallTime(wall: WallTime): number {
  const instant = new Date(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
  const isReal =
    instant.getFullYear() === wall.year &&
    instant.getMonth() === wall.month - 1 &&
    instant.getDate() === wall.day &&
    instant.getHours() === wall.hour &&
    instant.getMinutes() === wall.minute;
  if (isReal) {
    return instant.getTime();
  }
  return jumpInstantBefore(instant.getTime());
}

function firstTriggerOnDay(cron: OwnedCron, date: CalendarDay, afterMs: number): number | undefined {
  for (const hour of cron.hours) {
    for (const minute of cron.minutes) {
      const instant = instantOfWallTime({ ...date, hour, minute });
      if (instant > afterMs) {
        return instant;
      }
    }
  }
  return undefined;
}

function firesOnSomeDay(cron: OwnedCron): boolean {
  return wantedDays(cron, LEAP_PROBE_YEAR, PROBE_YEARS).next().done !== true;
}

export interface OwnedCron {
  /** Sorted, unique minutes 0-59. */
  readonly minutes: readonly number[];
  /** Sorted, unique hours 0-23. */
  readonly hours: readonly number[];
  /** Sorted, unique days of month 1-31. */
  readonly daysOfMonth: readonly number[];
  /** Sorted, unique months 1-12. */
  readonly months: readonly number[];
  /** Sorted, unique days of week 0-6, Sunday 0 (a 7 in the expression is folded into 0). */
  readonly daysOfWeek: readonly number[];
  /** The day-of-month field begins with `*`. */
  readonly isDayOfMonthWild: boolean;
  /** The day-of-week field begins with `*`. */
  readonly isDayOfWeekWild: boolean;
}

/** Parses a five-field numeric cron expression, or gives undefined when it is outside the documented syntax. */
export function parseOwnedCron(expression: string): OwnedCron | undefined {
  const fields = expression.trim().split(FIELD_SEPARATOR);
  const [minuteField, hourField, dayOfMonthField, monthField, dayOfWeekField] = fields;
  if (
    fields.length !== FIELD_COUNT ||
    minuteField === undefined ||
    hourField === undefined ||
    dayOfMonthField === undefined ||
    monthField === undefined ||
    dayOfWeekField === undefined
  ) {
    return undefined;
  }
  const minutes = valuesOfField(minuteField, MINUTES);
  const hours = valuesOfField(hourField, HOURS);
  const daysOfMonth = valuesOfField(dayOfMonthField, DAYS_OF_MONTH);
  const months = valuesOfField(monthField, MONTHS);
  const rawDaysOfWeek = valuesOfField(dayOfWeekField, DAYS_OF_WEEK);
  if (
    minutes === undefined ||
    hours === undefined ||
    daysOfMonth === undefined ||
    months === undefined ||
    rawDaysOfWeek === undefined
  ) {
    return undefined;
  }
  const folded = new Set<number>();
  for (const day of rawDaysOfWeek) {
    if (day === SUNDAY_ALIAS) {
      folded.add(SUNDAY);
    } else {
      folded.add(day);
    }
  }
  const cron: OwnedCron = {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek: [...folded].sort((left, right) => left - right),
    isDayOfMonthWild: dayOfMonthField.startsWith("*"),
    isDayOfWeekWild: dayOfWeekField.startsWith("*"),
  };
  if (!firesOnSomeDay(cron)) {
    return undefined;
  }
  return cron;
}

/**
 * The first whole-minute local wall-clock trigger strictly after `afterMs` (epoch ms), or undefined when
 * `afterMs` is not a usable time or no trigger falls within the next 60 years.
 */
export function nextOwnedCronAt(cron: OwnedCron, afterMs: number): number | undefined {
  const start = new Date(afterMs);
  if (Number.isNaN(start.getTime())) {
    return undefined;
  }
  const startKey = dayKeyOf({ year: start.getFullYear(), month: start.getMonth() + 1, day: start.getDate() });
  for (const date of wantedDays(cron, start.getFullYear(), SEARCH_YEARS)) {
    if (dayKeyOf(date) >= startKey) {
      const instant = firstTriggerOnDay(cron, date, afterMs);
      if (instant !== undefined) {
        return instant;
      }
    }
  }
  return undefined;
}
