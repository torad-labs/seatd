import { err, ok, type Result } from "#kernel/result.ts";

/** Each unit systemd writes a timespan in, in microseconds. A month and a year are systemd's own averages. */
const UNIT_USEC: Readonly<Record<string, number>> = {
  us: 1,
  ms: 1000,
  s: 1_000_000,
  min: 60_000_000,
  h: 3_600_000_000,
  d: 86_400_000_000,
  w: 604_800_000_000,
  month: 2_629_800_000_000,
  y: 31_557_600_000_000,
};
const DECIMAL_BASE = 10;
/** One part of a span: a whole number, a decimal of it, and its unit, as `1.500000s`. */
const PART = /^(?<whole>\d+)(?:\.(?<fraction>\d+))?(?<unit>[a-z]+)$/u;

function partUsec(part: string): number | undefined {
  const groups = PART.exec(part)?.groups;
  const unit = UNIT_USEC[groups?.unit ?? ""];
  if (groups?.whole === undefined || unit === undefined) {
    return undefined;
  }
  const fraction = groups.fraction ?? "";
  // Exact while the decimal has no more places than the unit has microseconds' places, as systemd writes it.
  return (
    Number(groups.whole) * unit +
    Math.round((Number(`0${fraction}`) * unit) / DECIMAL_BASE ** fraction.length)
  );
}

/**
 * A timespan as `systemctl show` writes one, `1min 1.500000s` or `0`, in microseconds, or why it is not one. `infinity`
 * is not a span: the caller reads it as no limit before it asks.
 */
export function parseTimespanUsec(written: string): Result<number, string> {
  if (written === "0") {
    return ok(0);
  }
  const parts = written.split(" ");
  let usec = 0;
  for (const part of parts) {
    const amount = partUsec(part);
    if (amount === undefined) {
      return err(`'${written}' is not a timespan systemd writes`);
    }
    usec += amount;
  }
  return ok(usec);
}
