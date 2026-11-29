/**
 * Wall time as ISO-8601 UTC with milliseconds, the form `Date#toISOString` writes (`2026-11-19T22:04:05.120Z`),
 * computed from the epoch milliseconds alone. The protocol package, the daemon's features and `server/` read no
 * `Date` (time comes from the Clock port), so the day is found by Howard Hinnant's `civil_from_days`, which holds for
 * every day of the proleptic Gregorian calendar.
 */

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const MS_PER_MINUTE: number = MS_PER_SECOND * SECONDS_PER_MINUTE;
const MS_PER_HOUR: number = MS_PER_MINUTE * MINUTES_PER_HOUR;
const MS_PER_DAY: number = MS_PER_HOUR * HOURS_PER_DAY;

/** Days from 0000-03-01 to 1970-01-01: the calendar is counted from a March, so a leap day ends each year. */
const EPOCH_SHIFT_DAYS = 719_468;
/** Days in one 400-year era of the Gregorian calendar. */
const DAYS_PER_ERA = 146_097;
const DAYS_PER_YEAR = 365;
const DAYS_PER_FOUR_YEARS = 1460;
const DAYS_PER_CENTURY = 36_524;
const YEARS_PER_ERA = 400;
const YEARS_PER_LEAP = 4;
const YEARS_PER_CENTURY = 100;
/** The month index counted from March, and the 153-day five-month cycle that places a day in it. */
const MONTH_CYCLE_DAYS = 153;
const MONTH_CYCLE_MONTHS = 5;
const MONTH_CYCLE_OFFSET = 2;
const MARCH_INDEX_LIMIT = 10;
const MONTHS_FROM_MARCH = 3;
const MONTHS_BACK_TO_JANUARY = 9;
const FEBRUARY = 2;

const YEAR_DIGITS = 4;
const TWO_DIGITS = 2;
const MS_DIGITS = 3;

interface CivilDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

function civilOfDays(daysSinceEpoch: number): CivilDay {
  const shifted = daysSinceEpoch + EPOCH_SHIFT_DAYS;
  const era = Math.floor(shifted / DAYS_PER_ERA);
  const dayOfEra = shifted - era * DAYS_PER_ERA;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / DAYS_PER_FOUR_YEARS) +
      Math.floor(dayOfEra / DAYS_PER_CENTURY) -
      Math.floor(dayOfEra / (DAYS_PER_ERA - 1))) /
      DAYS_PER_YEAR,
  );
  const dayOfYear =
    dayOfEra -
    (DAYS_PER_YEAR * yearOfEra +
      Math.floor(yearOfEra / YEARS_PER_LEAP) -
      Math.floor(yearOfEra / YEARS_PER_CENTURY));
  const monthFromMarch = Math.floor((MONTH_CYCLE_MONTHS * dayOfYear + MONTH_CYCLE_OFFSET) / MONTH_CYCLE_DAYS);
  const day =
    dayOfYear - Math.floor((MONTH_CYCLE_DAYS * monthFromMarch + MONTH_CYCLE_OFFSET) / MONTH_CYCLE_MONTHS) + 1;
  let month = monthFromMarch - MONTHS_BACK_TO_JANUARY;
  if (monthFromMarch < MARCH_INDEX_LIMIT) {
    month = monthFromMarch + MONTHS_FROM_MARCH;
  }
  let year = yearOfEra + era * YEARS_PER_ERA;
  if (month <= FEBRUARY) {
    year += 1;
  }
  return { year, month, day };
}

function padded(value: number, digits: number): string {
  return String(value).padStart(digits, "0");
}

/** `wallMs`, epoch milliseconds, as `YYYY-MM-DDTHH:MM:SS.mmmZ`. A fraction of a millisecond is dropped. */
function isoTimeOf(wallMs: number): string {
  const ms = Math.floor(wallMs);
  const days = Math.floor(ms / MS_PER_DAY);
  const msOfDay = ms - days * MS_PER_DAY;
  const { year, month, day } = civilOfDays(days);
  const hours = Math.floor(msOfDay / MS_PER_HOUR);
  const minutes = Math.floor((msOfDay % MS_PER_HOUR) / MS_PER_MINUTE);
  const seconds = Math.floor((msOfDay % MS_PER_MINUTE) / MS_PER_SECOND);
  const millis = msOfDay % MS_PER_SECOND;
  const date = `${padded(year, YEAR_DIGITS)}-${padded(month, TWO_DIGITS)}-${padded(day, TWO_DIGITS)}`;
  const time = `${padded(hours, TWO_DIGITS)}:${padded(minutes, TWO_DIGITS)}:${padded(seconds, TWO_DIGITS)}`;
  return `${date}T${time}.${padded(millis, MS_DIGITS)}Z`;
}

export { isoTimeOf };
